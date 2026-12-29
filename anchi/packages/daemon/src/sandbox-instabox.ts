import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { collect, type ExecResult, GuestError, NAME } from './guest.ts';
import type { SandboxBackend, SandboxCell } from './sandbox.ts';
import { type Tool, type ToolArch, TOOLS_DIR } from './sandbox-tools.ts';

const CONTAINER = 'anchi-cell';
/** The user's instabox Secret with a read-only GitHub token, for fetching private repositories. */
const READ_SECRET = 'ANCHI_GITHUB_READ';
const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The packages of a cell's base image (guest/anchi-build-base.sh), without Go and Rust. */
const DOCKERFILE = `FROM debian:bookworm-slim
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends \\
  git gh curl ca-certificates jq less procps unzip xz-utils openssh-client build-essential \\
  pkg-config libssl-dev python3-dev python3-pip python3-venv ripgrep fd-find sqlite3 zip file \\
  patch tree >/dev/null && ln -s /usr/bin/fdfind /usr/local/bin/fd && useradd -u 1000 -m agent
`;

/** Runs on the box as its user: the tools and the image, side by side, then the cell. */
function setupScript(tools: Tool[]): string {
  const downloads = tools.map(
    (t) => `curl -fsSL --retry 3 -o ~/anchi-tools/${t.name} ${quote(t.url)} & pids="$pids $!"`,
  );
  return `set -eu
mkdir -p ~/anchi-tools ~/anchi-run
pids=""
${downloads.join('\n')}
docker build -q -t anchi-base - >/dev/null <<'DOCKERFILE'
${DOCKERFILE}DOCKERFILE
for p in $pids; do wait $p; done
docker run -d --init --name ${CONTAINER} --network none --cap-drop ALL \\
  --security-opt no-new-privileges --pids-limit 4096 \\
  -v ~/anchi-tools:${TOOLS_DIR}:ro -v ~/anchi-run:/run/anchi:ro anchi-base sleep infinity >/dev/null
`;
}

/**
 * The relay's own copy of what it runs, out of the agent's reach, and a certificate for github.com
 * whose key stays on the box and which nothing but this container trusts.
 */
const RELAY_SETUP = `set -eu
umask 077
mkdir -p ~/anchi-relay && cd ~/anchi-relay
docker cp -q ${CONTAINER}:/opt/anchi/relay.mjs relay.mjs
docker cp -q ${CONTAINER}:/opt/node/bin/node node
docker cp -q ${CONTAINER}:/etc/ssl/certs/ca-certificates.crt ca.pem
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 \\
  -subj '/CN=github.com' -addext 'subjectAltName=DNS:github.com' -keyout key.pem -out cert.pem 2>/dev/null
docker exec -i --privileged -u root ${CONTAINER} sh -c '{ echo; cat; } >>/etc/ssl/certs/ca-certificates.crt' <cert.pem
`;

/**
 * An instabox VM per task. The VM has a network, so the agent runs in a container on it that has
 * none and no capabilities; the VM itself holds none of the user's secrets, at most instabox's
 * placeholder for a read-only GitHub token, used by the relay beside the container. The SSH token is in a
 * file only the user can read, never in a process's arguments, and ends with the box.
 */
export class InstaboxBackend implements SandboxBackend {
  readonly name = 'instabox';
  readonly arch: ToolArch = 'X64';
  readonly localTools = false;

  constructor(
    private readonly dir: string,
    private readonly bin = 'instabox',
    private readonly ssh = 'ssh',
  ) {}

  private run(args: string[], timeoutMs = 60_000): Promise<ExecResult> {
    return collect(spawn(this.bin, args, { stdio: ['pipe', 'pipe', 'pipe'] }), '', timeoutMs);
  }

  private name_(id: string): string {
    if (!NAME.test(id)) throw new GuestError('BAD_TASK');
    return `anchi-task-${id}`;
  }

  private config(id: string): string {
    return join(this.dir, `${this.name_(id)}.conf`);
  }

  async check(): Promise<void> {
    const r = await this.run(['whoami', '--json']).catch((err: Error) => {
      throw new GuestError('INSTABOX_UNAVAILABLE', err.message);
    });
    // Its exit code for a missing, ended or refused login.
    if (r.code === 3) throw new GuestError('INSTABOX_SIGNED_OUT');
    if (r.code !== 0) throw new GuestError('INSTABOX_UNAVAILABLE', r.stderr.trim().slice(-300));
  }

  /**
   * Whether the user stored a token for fetching. One the box could read, or send anywhere but
   * GitHub, is not used: fetching through this computer is only slower.
   */
  private async hasReadSecret(): Promise<boolean> {
    try {
      const r = await this.run(['secrets', 'ls', '--json']);
      const { items } = JSON.parse(r.stdout) as {
        items: { name: string; delivery: string; hosts: string[] }[];
      };
      return items.some(
        (s) => s.name === READ_SECRET && s.delivery === 'proxy' && s.hosts.join() === 'github.com',
      );
    } catch {
      return false;
    }
  }

  async create(id: string, tools: Tool[], cell: SandboxCell): Promise<void> {
    const name = this.name_(id);
    const read = cell.connectors.includes('github') && (await this.hasReadSecret());
    const created = await this.run(
      [
        ...['create', '--name', name, '--template', 'agent-browser', '--json'],
        ...['--secrets', read ? READ_SECRET : 'none', '--no-vault', '--meta', 'anchi=task'],
        // Waiting for the model looks idle. The box deletes itself if this computer never does.
        ...['--auto-suspend', '0', '--delete-after', '24h', '--ready-timeout', '5m'],
      ],
      6 * 60_000,
    );
    if (created.code !== 0)
      throw new GuestError('SANDBOX_CREATE_FAILED', created.stderr.trim().slice(-300));
    const token = await this.run(['ssh-token', name, '--ttl', '24h', '--json']);
    this.writeConfig(id, token);
    const child = this.remote(id, 'bash -s');
    const r = await collect(child, setupScript(tools), 8 * 60_000);
    if (r.code !== 0) throw new GuestError('SANDBOX_CREATE_FAILED', r.stderr.trim().slice(-300));
  }

  async installed(id: string): Promise<void> {
    const r = await collect(this.remote(id, 'bash -s'), RELAY_SETUP, 60_000);
    if (r.code !== 0) throw new GuestError('SANDBOX_INSTALL_FAILED', r.stderr.trim().slice(-300));
  }

  /** A login shell: instabox puts the placeholder and its proxy's CA in that environment. */
  relay(id: string, services: string[]): ChildProcessWithoutNullStreams {
    const line = `cd ~/anchi-relay && ANCHI_DIRECT=. exec ./node relay.mjs "$HOME/anchi-run" ${services.map(quote).join(' ')}`;
    return this.remote(id, `bash -lc ${quote(line)}`);
  }

  private writeConfig(id: string, result: ExecResult): void {
    let value: { token?: unknown; host?: unknown; port?: unknown };
    try {
      value = JSON.parse(result.stdout) as typeof value;
    } catch {
      throw new GuestError('SANDBOX_CREATE_FAILED', 'no SSH access to the box');
    }
    const { token, host, port } = value;
    // They become lines of an SSH configuration.
    if (
      typeof token !== 'string' ||
      !/^[A-Za-z0-9._~+-]{8,2000}$/.test(token) ||
      typeof host !== 'string' ||
      !/^[A-Za-z0-9.-]{1,253}$/.test(host) ||
      !/^\d{1,5}$/.test(String(port))
    )
      throw new GuestError('SANDBOX_CREATE_FAILED', 'unexpected SSH access');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const known = join(this.dir, 'known_hosts');
    writeFileSync(
      this.config(id),
      [
        'Host box',
        `HostName ${host}`,
        `Port ${String(port)}`,
        `User ${token}`,
        'StrictHostKeyChecking accept-new',
        `UserKnownHostsFile "${known}"`,
        'ForwardAgent no',
        'IdentityAgent none',
        'ServerAliveInterval 15',
        'ServerAliveCountMax 4',
        'LogLevel ERROR',
        '',
      ].join('\n'),
      { mode: 0o600 },
    );
  }

  private remote(id: string, command: string): ChildProcessWithoutNullStreams {
    return spawn(this.ssh, ['-F', this.config(id), '-T', 'box', command], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }

  spawn(id: string, args: string[], user: 'root' | 'agent'): ChildProcessWithoutNullStreams {
    // Root only installs files and reads the home; the container's own processes stay without
    // capabilities.
    const as = user === 'root' ? '--privileged -u root' : '-u agent';
    return this.remote(id, `docker exec -i ${as} ${CONTAINER} ${args.map(quote).join(' ')}`);
  }

  async destroy(id: string): Promise<void> {
    const r = await this.run(['rm', '--yes', this.name_(id)], 120_000);
    // 4: there is no such box.
    if (r.code !== 0 && r.code !== 4)
      throw new GuestError('SANDBOX_REMOVE_FAILED', r.stderr.trim().slice(-300));
    rmSync(this.config(id), { force: true });
  }

  async exists(id: string): Promise<boolean> {
    const r = await this.run(['get', this.name_(id), '--json'], 60_000);
    if (r.code === 4) return false;
    if (r.code !== 0) throw new GuestError('INSTABOX_UNAVAILABLE', r.stderr.trim().slice(-300));
    return true;
  }
}
