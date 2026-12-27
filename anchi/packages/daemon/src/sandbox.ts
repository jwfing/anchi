import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { connect } from 'node:net';
import { Duplex } from 'node:stream';
import { serveEgressRelay, type HostRelay } from './egress-relay.ts';
import { collect, type ExecResult, GuestError, NAME } from './guest.ts';
import { connectorPlaceholders } from './host-placement.ts';

/**
 * A task cell in a sandbox made for it (docs/architecture/REMOTE_SANDBOX_PLAN.md). The backend
 * says where the sandbox runs; everything else is the same everywhere: the sandbox has no
 * network, its proxy traffic comes back over the stdio of one command, the proxy knows it by
 * the listener that relay is connected to, and it holds placeholders only.
 */
export interface SandboxBackend {
  readonly name: string;
  /** Throws a GuestError when this backend cannot give the isolation promised above. */
  check(): Promise<void>;
  /** Creates an empty sandbox without network access or anything of this computer in it. */
  create(id: string): Promise<void>;
  /** A command in the sandbox whose stdio the caller owns. */
  spawn(id: string, args: string[], user: 'root' | 'agent'): ChildProcessWithoutNullStreams;
  /** Removes the sandbox and everything in it, running or not; one that is gone is fine. */
  destroy(id: string): Promise<void>;
  /** The ids of the sandboxes this backend still has, for cleaning up after a crash. */
  list(): Promise<string[]>;
}

/** The services' side of a sandbox: its registration with the proxy. */
export interface SandboxRegistrar {
  register(cell: SandboxCell): Promise<{ socket: string; identifiers: Record<string, string> }>;
  unregister(task: string): Promise<void>;
}

export interface SandboxCell {
  task: string;
  agent: string;
  runtime: 'claude-code' | 'codex';
  connectors: string[];
  ask: string[];
  egress?: string[];
  highRiskDisabled?: string[];
}

const RELAY_READY_MS = 30_000;
const NODE = '/opt/node/bin/node';
const CA_FILE = '/etc/ssl/certs/ca-certificates.crt';
const PROXY = 'http://127.0.0.1:3128';
const PLACEHOLDER = 'anchi-placeholder';

const base64url = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** Codex's auth.json with placeholders, as guest/anchi_cell.py `codex_placeholder` writes it. */
export function codexPlaceholder(account: string, now = new Date()): string {
  const exp = Math.floor(now.getTime() / 1000) + 30 * 86_400;
  const claims = { chatgpt_plan_type: 'plus', chatgpt_account_id: account };
  const jwt = (body: object) =>
    `${base64url({ alg: 'none', typ: 'JWT' })}.${base64url(body)}.${PLACEHOLDER}`;
  const auth = { 'https://api.openai.com/auth': claims };
  return JSON.stringify({
    OPENAI_API_KEY: null,
    tokens: {
      id_token: jwt({ email: `${PLACEHOLDER}@example.invalid`, exp, ...auth }),
      access_token: jwt({ exp, ...auth }),
      refresh_token: PLACEHOLDER,
      account_id: account,
    },
    last_refresh: now.toISOString().replace(/\.\d+Z$/, 'Z'),
  });
}

const CODEX_CONFIG = `cli_auth_credentials_store = "file"

[mcp_servers.anchi]
command = "${NODE}"
args = ["/opt/anchi/mcp.mjs"]
startup_timeout_sec = 10
tool_timeout_sec = 3600
`;

/** The runner's whole environment: nothing the sandbox came with is kept. */
export function sandboxEnvironment(
  cell: SandboxCell,
  identifiers: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {
    HOME: '/home/agent',
    USER: 'agent',
    PATH: '/opt/claude/bin:/opt/codex/bin:/opt/node/bin:/usr/local/bin:/usr/bin:/bin',
    LANG: 'C.UTF-8',
    CODEX_HOME: '/home/agent/.codex',
    CLAUDE_CONFIG_DIR: '/home/agent/.claude',
    ANCHI_TASK: cell.task,
    ANCHI_AGENT: cell.agent,
    ANCHI_RUNTIME: cell.runtime,
    GIT_AUTHOR_NAME: `${cell.agent} (Anchi agent)`,
    GIT_AUTHOR_EMAIL: `${cell.agent}@agents.anchi.invalid`,
    GIT_COMMITTER_NAME: `${cell.agent} (Anchi agent)`,
    GIT_COMMITTER_EMAIL: `${cell.agent}@agents.anchi.invalid`,
    GIT_TERMINAL_PROMPT: '0',
    HTTPS_PROXY: PROXY,
    HTTP_PROXY: PROXY,
    https_proxy: PROXY,
    http_proxy: PROXY,
    NO_PROXY: 'localhost,127.0.0.1',
    no_proxy: 'localhost,127.0.0.1',
    ...connectorPlaceholders(cell.connectors),
  };
  for (const name of [
    'SSL_CERT_FILE',
    'NODE_EXTRA_CA_CERTS',
    'REQUESTS_CA_BUNDLE',
    'AWS_CA_BUNDLE',
    'CURL_CA_BUNDLE',
    'GIT_SSL_CAINFO',
  ])
    env[name] = CA_FILE;
  if (cell.connectors.includes('github')) env.GH_PROMPT_DISABLED = '1';
  if (cell.runtime === 'claude-code') {
    if (identifiers.claude_kind === 'api_key')
      env.ANTHROPIC_API_KEY = `sk-ant-api03-${PLACEHOLDER}-${'0'.repeat(40)}`;
    else env.CLAUDE_CODE_OAUTH_TOKEN = `sk-ant-oat01-${PLACEHOLDER}-${'0'.repeat(40)}`;
    env.DISABLE_AUTOUPDATER = '1';
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
    env.MCP_TOOL_TIMEOUT = '3600000';
  }
  return env;
}

async function done(what: string, result: Promise<ExecResult>): Promise<ExecResult> {
  const r = await result;
  if (r.code !== 0) throw new GuestError(what, r.stderr.trim().slice(-300) || undefined);
  return r;
}

export interface RunningSandbox {
  /** The cell runner, for a CellSession. */
  child: ChildProcessWithoutNullStreams;
  /** Ends the sandbox's access at once, then removes it. Safe to call twice. */
  stop(): Promise<void>;
}

export class Sandboxes {
  constructor(
    private readonly backend: SandboxBackend,
    private readonly registrar: SandboxRegistrar,
    /**
     * A tar stream of what every sandbox needs: /opt/node, /opt/anchi and the runtime, and the
     * proxy's CA bundle at CA_FILE.
     */
    private readonly files: () => ChildProcessWithoutNullStreams,
    private readonly log: (line: string) => void = () => {},
  ) {}

  async start(cell: SandboxCell): Promise<RunningSandbox> {
    const { backend } = this;
    const { task } = cell;
    if (!NAME.test(task) || !NAME.test(cell.agent)) throw new GuestError('BAD_TASK');
    await backend.check();
    const { socket, identifiers } = await this.registrar.register(cell);
    let relay: HostRelay | undefined;
    const children: ChildProcessWithoutNullStreams[] = [];
    let stopping: Promise<void> | undefined;
    const stop = () =>
      (stopping ??= (async () => {
        // Access first: whatever happens to the sandbox after this, it reaches nothing.
        relay?.close();
        const unregistered = this.registrar.unregister(task);
        for (const child of children) child.kill('SIGTERM');
        const results = await Promise.allSettled([unregistered, backend.destroy(task)]);
        const failed = results.find((r) => r.status === 'rejected');
        if (failed) throw failed.reason;
      })());
    try {
      await backend.create(task);
      await this.install(task);
      if (cell.runtime === 'codex') {
        await this.write(task, '.codex/auth.json', codexPlaceholder(identifiers.codex_account_id!));
        await this.write(task, '.codex/config.toml', CODEX_CONFIG);
      }
      const channel = backend.spawn(task, [NODE, '/opt/anchi/relay.mjs', '/run/anchi'], 'agent');
      children.push(channel);
      channel.stderr.resume();
      relay = serveEgressRelay(
        Duplex.from({ readable: channel.stdout, writable: channel.stdin } as never),
        () => connect({ path: socket, allowHalfOpen: true }),
      );
      const timer = setTimeout(() => relay!.close(), RELAY_READY_MS);
      await relay.ready.finally(() => clearTimeout(timer));
      const env = Object.entries(sandboxEnvironment(cell, identifiers));
      const child = backend.spawn(
        task,
        ['env', '-i', ...env.map(([k, v]) => `${k}=${v}`), NODE, '/opt/anchi/runner.mjs'],
        'agent',
      );
      children.push(child);
      // Without its relay the runner can only fail slowly; end the cell instead.
      void relay.closed.then(() => child.kill('SIGTERM'));
      child.on('close', () => {
        stop().catch((err: Error) => this.log(`sandbox ${task} not removed: ${err.message}`));
      });
      return { child, stop };
    } catch (err) {
      await stop().catch((e: Error) => this.log(`sandbox ${task} not removed: ${e.message}`));
      throw err;
    }
  }

  /** Removes sandboxes left by a daemon that did not stop cleanly. */
  async reap(keep: readonly string[] = []): Promise<string[]> {
    const stale = (await this.backend.list()).filter((id) => !keep.includes(id));
    for (const id of stale) await this.backend.destroy(id);
    return stale;
  }

  private async install(task: string): Promise<void> {
    const source = this.files();
    const target = this.backend.spawn(
      task,
      [
        'sh',
        '-c',
        'tar -x --no-same-owner -C / && install -d -o agent -m 0755 /run/anchi && ' +
          'install -d -o agent -m 0700 /home/agent/.codex /home/agent/.claude',
      ],
      'root',
    );
    source.stdin.end();
    const packed = new Promise<number>((resolve, reject) => {
      source.on('error', reject);
      source.on('close', (code) => resolve(code ?? -1));
    });
    source.stderr.resume();
    const stdin = target.stdin;
    const finished = new Promise<ExecResult>((resolve, reject) => {
      let stderr = '';
      target.stderr.on('data', (b: Buffer) => (stderr = (stderr + b.toString()).slice(-2000)));
      target.stdout.resume();
      target.on('error', reject);
      target.on('close', (code) => resolve({ code: code ?? -1, stdout: '', stderr }));
    });
    stdin.on('error', () => source.kill());
    source.stdout.pipe(stdin);
    const [code] = await Promise.all([packed, done('SANDBOX_INSTALL_FAILED', finished)]);
    if (code !== 0) throw new GuestError('SANDBOX_INSTALL_FAILED', 'packing failed');
  }

  private async write(task: string, path: string, content: string): Promise<void> {
    const child = this.backend.spawn(
      task,
      ['sh', '-c', 'umask 077; cat > "/home/agent/$1"', 'sh', path],
      'agent',
    );
    await done('SANDBOX_INSTALL_FAILED', collect(child, content, 30_000));
  }
}

/** Specific enough that cleaning up never takes a sandbox the user named. */
const PREFIX = 'anchi-task-';

/**
 * Docker Sandboxes on this computer: a microVM per task, with its own kernel and Docker. Its
 * network is denied for every host by a rule of its own, which wins over any allow rule the
 * user or a kit has.
 */
export class SbxBackend implements SandboxBackend {
  readonly name = 'sbx';

  constructor(
    private readonly bin = 'sbx',
    private readonly limits = { cpus: 2, memory: '4g' },
  ) {}

  private run(args: string[], timeoutMs = 60_000): Promise<ExecResult> {
    return collect(
      spawn(this.bin, ['--no-input', ...args], { stdio: ['pipe', 'pipe', 'pipe'] }),
      '',
      timeoutMs,
    );
  }

  async check(): Promise<void> {
    const forwarding = await done(
      'SBX_UNAVAILABLE',
      this.run(['settings', 'get', 'ssh.agentForwardingEnabled']).catch((err: Error) => {
        throw new GuestError('SBX_UNAVAILABLE', err.message);
      }),
    );
    // On by default, and for the whole installation: a sandbox could sign with the user's keys.
    if (forwarding.stdout.trim() !== 'false')
      throw new GuestError(
        'SBX_SSH_AGENT_FORWARDING',
        'run `sbx settings set ssh.agentForwardingEnabled false`, then `sbx daemon restart`',
      );
  }

  async create(id: string): Promise<void> {
    const name = PREFIX + id;
    await done(
      'SANDBOX_CREATE_FAILED',
      this.run(
        [
          ...['create', '--name', name, '--no-progress', '--skills', 'off', '--static-mcp', 'none'],
          ...['--deny-network', '**', '--cpus', String(this.limits.cpus)],
          ...['--memory', this.limits.memory, 'shell'],
        ],
        600_000,
      ),
    );
    // The setting above only counts once sbx's daemon has restarted, so look at the result too.
    const agent = await collect(
      this.spawn(id, ['sh', '-lc', 'test -z "$SSH_AUTH_SOCK"'], 'agent'),
      '',
      60_000,
    );
    if (agent.code !== 0)
      throw new GuestError('SBX_SSH_AGENT_FORWARDING', 'run `sbx daemon restart`');
  }

  spawn(id: string, args: string[], user: 'root' | 'agent'): ChildProcessWithoutNullStreams {
    return spawn(
      this.bin,
      ['--no-input', 'exec', '-i', '--no-progress', '-u', user, PREFIX + id, ...args],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
  }

  /** `rm` and not the end of `exec`: a process outlives the `sbx exec` that started it. */
  async destroy(id: string): Promise<void> {
    const r = await this.run(['rm', '--force', PREFIX + id], 120_000);
    if (r.code !== 0 && (await this.list()).includes(id))
      throw new GuestError('SANDBOX_REMOVE_FAILED', r.stderr.trim().slice(-300));
  }

  async list(): Promise<string[]> {
    const r = await done('SBX_UNAVAILABLE', this.run(['ls', '--json']));
    const rows = JSON.parse(r.stdout || '[]') as { name?: unknown }[];
    return rows
      .map((row) => String(row.name ?? ''))
      .filter((name) => name.startsWith(PREFIX) && NAME.test(name.slice(PREFIX.length)))
      .map((name) => name.slice(PREFIX.length));
  }
}
