import { spawn } from 'node:child_process';
import { sanitizeLine } from '@anchi/core';
import type { DaemonStatus, SetupStatus, TaskRow } from '@anchi/protocol';
import type { Confirmation, Read } from './bridge.ts';
import { compareVersions } from './updates.ts';
import type { ServerState } from '../shared.ts';

/**
 * Runs on this computer with the CLI as $1. The app starts the stopped daemon again when it
 * reconnects; a login service is rewritten to the new version first.
 */
export const LOCAL_UPGRADE = `set -eu
anchi=$1
"$anchi" update
"$anchi" --server local daemon stop || true
if [ -f "$HOME/Library/LaunchAgents/dev.anchi.daemon.plist" ] || [ -f "\${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/anchi-daemon.service" ]; then
  "$anchi" --server local daemon install
fi`;

/** Runs a fixed script; only its last output, sanitized, reaches an error message. */
export function runScript(command: string, args: string[], label: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 900_000 });
    let output = '';
    const collect = (data: Buffer) => {
      output = (output + data.toString('utf8')).slice(-8000);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(`${label} failed (${signal ?? code}): ${sanitizeLine(output).slice(-4000)}`),
        );
    });
  });
}

/** Refuses while a cell runs or a task is queued or running: an upgrade restarts the daemon. */
async function idle(read: Read) {
  const status = (await read('daemon.status', {})) as DaemonStatus;
  const busy = [];
  for (const state of ['running', 'queued'] as const) {
    busy.push(...((await read('tasks.search', { status: state, limit: 1 })) as TaskRow[]));
  }
  if (status.cells > 0 || busy.length > 0)
    throw new Error('Tasks are running. Upgrade after they finish.');
  return status;
}

/** Upgrades the daemon on this computer; the window decides nothing but when. */
export class Upgrade {
  private running = false;

  constructor(
    private opts: {
      state(): ServerState;
      latest(): string | null;
      lease(): { read: Read; check(): void };
      confirm(question: Confirmation): Promise<boolean>;
      run(): Promise<void>;
      reconnect(): Promise<void>;
      /** Resolves with the state once `ready` holds, or rejects after the timeout. */
      wait(ready: (state: ServerState) => boolean): Promise<ServerState>;
      changed(): void;
    },
  ) {}

  get busy() {
    return this.running;
  }

  /** The latest release, if the connected daemon is behind it. */
  newer(state: ServerState): string | undefined {
    const latest = this.opts.latest();
    return state.status === 'connected' &&
      state.version &&
      latest &&
      compareVersions(latest, state.version) === 1
      ? latest
      : undefined;
  }

  async upgrade(): Promise<boolean> {
    if (this.running) throw new Error('an upgrade is already running');
    const lease = this.opts.lease();
    const status = await idle(lease.read);
    if (status.install !== 'release')
      throw new Error('Anchi runs from a source checkout. Upgrade it there with git pull.');
    const version = this.newer({ ...this.opts.state(), version: status.version });
    if (!version) throw new Error('This is already the latest Anchi release.');
    if (
      !(await this.opts.confirm({
        message: `Upgrade Anchi to ${version}?`,
        detail:
          `Anchi ${status.version} → ${version}\n\n` +
          `Anchi installs the verified ${version} release, including this app, and restarts the daemon. ` +
          'No task may start until it finishes. Agents, task history and credentials are kept.\n\n' +
          'Reopen Anchi afterwards to use the new app.',
        button: 'Upgrade',
      }))
    )
      return false;
    lease.check();
    this.running = true;
    this.opts.changed();
    try {
      // A task may have started while the dialog was open.
      await idle(lease.read);
      await this.opts.run();
      await this.opts.reconnect();
      await this.opts.wait(
        (s) =>
          s.status === 'connected' &&
          !!s.version &&
          (compareVersions(s.version, version) ?? -1) >= 0,
      );
      const { read } = this.opts.lease();
      const setup = (await read('setup.status', {})) as SetupStatus;
      if (setup.installed && setup.guestOutdated) {
        await read('setup.prepare', {
          runtime: setup.preparedRuntimes?.[0] ?? 'codex',
          confirm: true,
        });
      }
      return true;
    } finally {
      this.running = false;
      this.opts.changed();
    }
  }
}
