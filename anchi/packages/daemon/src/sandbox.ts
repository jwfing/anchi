import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { connect } from 'node:net';
import { Duplex } from 'node:stream';
import { serveEgressRelay, type HostRelay } from './egress-relay.ts';
import { collect, type ExecResult, feed, GuestError, NAME, within } from './guest.ts';
import { connectorPlaceholders } from './host-placement.ts';
import { type Tool, type ToolArch, TOOLS_DIR } from './sandbox-tools.ts';

/**
 * A task cell in a sandbox made for it (docs/architecture/REMOTE_SANDBOX_PLAN.md). The backend
 * says where the sandbox runs; everything else is the same everywhere: the sandbox has no
 * network, its proxy traffic comes back over the stdio of one command, the proxy knows it by
 * the listener that relay is connected to, and it holds placeholders only.
 */
export interface SandboxBackend {
  readonly name: string;
  readonly arch: ToolArch;
  /** The tools are sent from this computer, which must have downloaded them. */
  readonly localTools: boolean;
  /** Throws a GuestError when this backend cannot give the isolation promised above. */
  check(): Promise<void>;
  /**
   * Creates a sandbox without network access or anything of this computer in it, with a user
   * `agent` and the tools' archives, unpacked by the caller, in TOOLS_DIR under their names.
   */
  create(id: string, tools: Tool[], cell: SandboxCell): Promise<void>;
  /** Called once the proxy's CA and the runtime are in place. */
  installed?(id: string): Promise<void>;
  /** A command in the sandbox whose stdio the caller owns. */
  spawn(id: string, args: string[], user: 'root' | 'agent'): ChildProcessWithoutNullStreams;
  /** The relay beside the agent's container, where there is a place beside it; else it runs inside. */
  relay?(id: string, services: string[]): ChildProcessWithoutNullStreams;
  /** Removes the sandbox and everything in it, running or not; one that is gone is fine. */
  destroy(id: string): Promise<void>;
  /** Whether the sandbox is still there, running or not; throws when that cannot be told. */
  exists(id: string): Promise<boolean>;
}

/** The services' side of a sandbox: its registration with the proxy. */
export interface SandboxRegistrar {
  register(cell: SandboxCell): Promise<{
    socket: string;
    /** The sockets of the connectors that work through tools, by connector. */
    services?: Record<string, string>;
    identifiers: Record<string, string>;
  }>;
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
  access?: { levels: Record<string, 'read' | 'comment'>; commentOn: string | null };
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

const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const GIT_NAME = /^[^\p{C}$%\\<>"'`]{1,100}$/u;

/**
 * Commits are authored by the GitHub account the connector is linked to, through its noreply
 * address, as guest/anchi_cell.py `git_author` does; without GitHub, by the agent.
 */
function gitAuthor(cell: SandboxCell, identifiers: Record<string, string>): [string, string] {
  const { github_login: login, github_id: id, github_name: name } = identifiers;
  if (
    cell.connectors.includes('github') &&
    login &&
    GITHUB_LOGIN.test(login) &&
    id &&
    /^[1-9]\d{0,15}$/.test(id) &&
    name &&
    GIT_NAME.test(name)
  )
    return [name, `${id}+${login}@users.noreply.github.com`];
  return [`${cell.agent} (Anchi agent)`, `${cell.agent}@agents.anchi.invalid`];
}

/** The runner's whole environment: nothing the sandbox came with is kept. */
export function sandboxEnvironment(
  cell: SandboxCell,
  identifiers: Record<string, string>,
): Record<string, string> {
  const [author, email] = gitAuthor(cell, identifiers);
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
    GIT_AUTHOR_NAME: author,
    GIT_AUTHOR_EMAIL: email,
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
  if (identifiers.aws_region) env.AWS_REGION = env.AWS_DEFAULT_REGION = identifiers.aws_region;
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
  /** The runner has ended or the sandbox lost its access: `stop` should follow. */
  ended: Promise<void>;
  /** Ends the sandbox's access at once, then saves its home and removes it. Safe to repeat. */
  stop(): Promise<void>;
}

export interface SandboxFiles {
  tools: Tool[];
  /** A tar stream unpacked at `/`: /opt/anchi, the skills, and the proxy's CA bundle. */
  pack(): ChildProcessWithoutNullStreams;
  /** Puts the task's saved home back, if it has one. */
  restore(id: string): Promise<void>;
  /**
   * Saves the task's home; called only once the runner was started. When it throws, the sandbox
   * is kept: it holds the only copy of the task's work.
   */
  save(id: string): Promise<void>;
}

/** For sending files to a sandbox and unpacking them, the largest being a saved home. */
export const STEP_MS = 10 * 60_000;

/** Unpacks the tools as root; the archives are checked here, wherever they came from. */
const INSTALL = `set -eu
umask 022
cd ${TOOLS_DIR}
while [ $# -gt 0 ]; do echo "$2  $1" | sha256sum -c - >/dev/null; shift 2; done
mkdir -p /opt/node /opt/anchi
if command -v xz >/dev/null; then
  tar -xJf node --no-same-owner --strip-components=1 -C /opt/node
else
  python3 -I -c 'import tarfile; tarfile.open("node").extractall("/opt/anchi-node", filter="tar")'
  rm -rf /opt/node && mv /opt/anchi-node/* /opt/node && rmdir /opt/anchi-node
fi
if [ -f claude ]; then
  mkdir -p /opt/claude/bin
  tar -xzOf claude package/claude >/opt/claude/bin/claude
  chmod 0755 /opt/claude/bin/claude
fi
if [ -f codex ]; then
  mkdir -p /opt/codex
  tar -xzf codex --no-same-owner -C /opt/codex
  rm -rf /opt/codex/codex-resources/voice
  ln -sf codex /opt/codex/bin/codex-linux-sandbox
fi
tar -x --no-same-owner -C /
git config --system url."https://github.com/".insteadOf git@github.com:
git config --system --add url."https://github.com/".insteadOf ssh://git@github.com/
[ -d /run/anchi ] || install -d -o agent -g agent -m 0755 /run/anchi
install -d -o agent -g agent -m 0700 /home/agent`;

/**
 * Starts a task's sandbox as `id`. Nothing is left behind when a step fails; the caller keeps
 * the id, to remove the sandbox after a crash.
 */
export async function startSandbox(
  id: string,
  cell: SandboxCell,
  backend: SandboxBackend,
  registrar: SandboxRegistrar,
  files: SandboxFiles,
  log: (line: string) => void = () => {},
  cancelled: () => boolean = () => false,
): Promise<RunningSandbox> {
  /** Between two steps: one under way is let finish, so that what it made can be removed. */
  const goOn = () => {
    if (cancelled()) throw new GuestError('SANDBOX_CANCELLED');
  };
  const { task } = cell;
  if (!NAME.test(id) || !NAME.test(task) || !NAME.test(cell.agent))
    throw new GuestError('BAD_TASK');
  await backend.check();
  const { socket, services = {}, identifiers } = await registrar.register(cell);
  let relay: HostRelay | undefined;
  let started = false;
  const children: ChildProcessWithoutNullStreams[] = [];
  let stopping: Promise<void> | undefined;
  const stop = () =>
    (stopping ??= (async () => {
      // Access first: whatever happens to the sandbox after this, it reaches nothing.
      relay?.close();
      const unregistered = registrar.unregister(task).catch((err: Error) => err);
      for (const child of children) child.kill('SIGTERM');
      if (started) await files.save(id);
      await backend.destroy(id);
      // Not a reason to keep anything: the relay, the only way to that socket, is closed.
      const failed = await unregistered;
      if (failed) log(`the proxy identity of ${task} was not removed: ${failed.message}`);
    })());
  try {
    goOn();
    await backend.create(id, files.tools, cell);
    goOn();
    await install(id, backend, files);
    goOn();
    await backend.installed?.(id);
    goOn();
    await files.restore(id);
    goOn();
    await run(backend, id, 'mkdir -p ~/work ~/.codex ~/.claude && chmod 0700 ~/.codex ~/.claude');
    if (cell.runtime === 'codex') {
      await write(backend, id, '.codex/auth.json', codexPlaceholder(identifiers.codex_account_id!));
      await write(backend, id, '.codex/config.toml', CODEX_CONFIG);
      await run(
        backend,
        id,
        'rm -rf ~/.codex/skills; [ ! -d /opt/anchi-skills/skills ] || ln -s /opt/anchi-skills/skills ~/.codex/skills',
      );
    }
    const names = Object.keys(services);
    const channel =
      backend.relay?.(id, names) ??
      backend.spawn(id, [NODE, '/opt/anchi/relay.mjs', '/run/anchi', ...names], 'agent');
    children.push(channel);
    channel.stderr.resume();
    relay = serveEgressRelay(
      Duplex.from({ readable: channel.stdout, writable: channel.stdin } as never),
      () => connect({ path: socket, allowHalfOpen: true }),
      new Map(
        Object.entries(services).map(([name, path]) => [
          name,
          () => connect({ path, allowHalfOpen: true }),
        ]),
      ),
    );
    const timer = setTimeout(() => relay!.close(), RELAY_READY_MS);
    await relay.ready.finally(() => clearTimeout(timer));
    goOn();
    const env = Object.entries(sandboxEnvironment(cell, identifiers));
    const child = backend.spawn(
      id,
      ['env', '-i', ...env.map(([k, v]) => `${k}=${v}`), NODE, '/opt/anchi/runner.mjs'],
      'agent',
    );
    started = true;
    children.push(child);
    const ended = Promise.race([
      // Without its relay the runner can only fail slowly; end the cell instead.
      relay.closed.then(() => undefined),
      new Promise<void>((resolve) => child.once('close', () => resolve())),
    ]);
    return { child, ended, stop };
  } catch (err) {
    await stop().catch((e: Error) => log(`sandbox ${id} not removed: ${e.message}`));
    throw err;
  }
}

async function install(id: string, backend: SandboxBackend, files: SandboxFiles): Promise<void> {
  const sums = files.tools.flatMap((tool) => [tool.name, tool.sha256]);
  const target = backend.spawn(id, ['sh', '-c', INSTALL, 'sh', ...sums], 'root');
  const failed = (err: Error) => {
    throw new GuestError('SANDBOX_INSTALL_FAILED', err.message);
  };
  const source = files.pack();
  source.stdin.end();
  source.stderr.resume();
  const packed = new Promise<number>((resolve, reject) => {
    source.on('error', reject);
    source.on('close', (code) => resolve(code ?? -1));
  });
  packed.catch(() => {});
  try {
    const unpacked = await feed(target, source.stdout, STEP_MS).catch(failed);
    if (unpacked.code !== 0)
      throw new GuestError('SANDBOX_INSTALL_FAILED', unpacked.stderr.trim().slice(-300));
    const code = await within(STEP_MS, packed, () => {}).catch(failed);
    if (code !== 0) throw new GuestError('SANDBOX_INSTALL_FAILED', 'packing failed');
  } finally {
    source.kill('SIGKILL');
  }
}

/** A shell line as the agent, in its home. */
async function run(backend: SandboxBackend, id: string, line: string, stdin = ''): Promise<void> {
  const child = backend.spawn(
    id,
    ['env', 'HOME=/home/agent', 'sh', '-c', `cd ~ && ${line}`],
    'agent',
  );
  await done('SANDBOX_INSTALL_FAILED', collect(child, stdin, 60_000));
}

function write(backend: SandboxBackend, id: string, path: string, content: string): Promise<void> {
  return run(backend, id, `umask 077 && cat > '${path}'`, content);
}

const PREFIX = 'anchi-task-';

const DOCKER_PROXY = `set -eu
command -v dockerd >/dev/null || exit 0
proxies='"http-proxy":"${PROXY}","https-proxy":"${PROXY}","no-proxy":"localhost,127.0.0.1"'
mkdir -p /etc/docker /home/agent/.docker
echo "{\\"proxies\\":{$proxies}}" >/etc/docker/daemon.json
echo '{"proxies":{"default":{"httpProxy":"${PROXY}","httpsProxy":"${PROXY}","noProxy":"localhost,127.0.0.1"}}}' >/home/agent/.docker/config.json
chown -R agent /home/agent/.docker
pkill -x dockerd || true
i=0; while pgrep -x dockerd >/dev/null && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done
env -i PATH="$PATH" setsid dockerd >/var/log/anchi-dockerd.log 2>&1 </dev/null &
i=0; until docker info >/dev/null 2>&1; do [ $i -lt 100 ] || exit 1; sleep 0.2; i=$((i+1)); done`;

/**
 * Docker Sandboxes on this computer: a microVM per task, with its own kernel and Docker. Its
 * network is denied for every host by a rule of its own, which wins over any allow rule the
 * user or a kit has.
 */
export class SbxBackend implements SandboxBackend {
  readonly name = 'sbx';
  readonly arch: ToolArch = process.arch === 'arm64' ? 'ARM64' : 'X64';
  readonly localTools = true;

  constructor(
    private readonly bin = 'sbx',
    /** Where a tool's downloaded archive is on this computer. */
    private readonly archive: (tool: Tool) => string = () => '',
    private readonly limits = { cpus: 2, memory: '4g' },
  ) {}

  private async run(args: string[], timeoutMs = 60_000): Promise<ExecResult> {
    const r = await collect(
      spawn(this.bin, ['--no-input', ...args], { stdio: ['pipe', 'pipe', 'pipe'] }),
      '',
      timeoutMs,
    );
    // Docker can end the login at any time; every command then fails with this.
    if (r.code !== 0 && /^error: not signed in to Docker/m.test(r.stderr))
      throw new GuestError('SBX_SIGNED_OUT');
    return r;
  }

  async check(): Promise<void> {
    const forwarding = await done(
      'SBX_UNAVAILABLE',
      this.run(['settings', 'get', 'ssh.agentForwardingEnabled']).catch((err: Error) => {
        if (err instanceof GuestError) throw err;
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

  async create(id: string, tools: Tool[]): Promise<void> {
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
    await Promise.all(tools.map((tool) => this.send(id, tool)));
  }

  private async send(id: string, tool: Tool): Promise<void> {
    const target = this.spawn(
      id,
      ['sh', '-c', `mkdir -p ${TOOLS_DIR} && cat > ${TOOLS_DIR}/${tool.name}`],
      'root',
    );
    const r = await feed(target, createReadStream(this.archive(tool)), STEP_MS);
    if (r.code !== 0) throw new GuestError('SANDBOX_INSTALL_FAILED', tool.name);
  }

  /**
   * The sandbox's own Docker Engine starts with sbx's proxy, which is denied. It is started again
   * with Anchi's, so images are pulled through the relay under the agent's egress list.
   */
  async installed(id: string): Promise<void> {
    await done(
      'SANDBOX_DOCKER_FAILED',
      collect(this.spawn(id, ['sh', '-c', DOCKER_PROXY], 'root'), '', 60_000),
    );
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

  async exists(id: string): Promise<boolean> {
    return (await this.list()).includes(id);
  }

  private async list(): Promise<string[]> {
    const r = await done('SBX_UNAVAILABLE', this.run(['ls', '--json']));
    const rows = JSON.parse(r.stdout || '[]') as { name?: unknown }[];
    return rows
      .map((row) => String(row.name ?? ''))
      .filter((name) => name.startsWith(PREFIX) && NAME.test(name.slice(PREFIX.length)))
      .map((name) => name.slice(PREFIX.length));
  }
}
