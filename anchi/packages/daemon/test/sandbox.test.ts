import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  codexPlaceholder,
  type SandboxBackend,
  type SandboxCell,
  sandboxEnvironment,
  Sandboxes,
  SbxBackend,
} from '../src/sandbox.ts';

const RELAY = fileURLToPath(new URL('../../cell-runner/src/relay-main.ts', import.meta.url));
const TSX = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url));
const cell: SandboxCell = {
  task: 'dev',
  agent: 'dev-agent',
  runtime: 'claude-code',
  connectors: ['github'],
  ask: [],
};

/** Runs the "sandbox" as local processes: the real relay, and a runner that waits. */
class LocalBackend implements SandboxBackend {
  readonly name = 'local';
  calls: string[] = [];
  boxes = new Set<string>();
  failCreate = false;
  constructor(private readonly dir: string) {}
  async check() {}
  async create(id: string) {
    this.calls.push('create');
    if (this.failCreate) throw new Error('SANDBOX_CREATE_FAILED');
    this.boxes.add(id);
  }
  spawn(_id: string, args: string[]) {
    const line = args.join(' ');
    if (line.includes('relay.mjs')) return spawn(TSX, [RELAY, this.dir]);
    if (line.includes('runner.mjs')) {
      this.calls.push('runner');
      return spawn('cat');
    }
    return spawn('sh', ['-c', 'cat >/dev/null']);
  }
  async destroy(id: string) {
    this.calls.push('destroy');
    this.boxes.delete(id);
  }
  async list() {
    return [...this.boxes];
  }
}

describe('sandboxes', () => {
  let proxy: Server;
  let dir: string;
  let backend: LocalBackend;
  let calls: string[];
  let sandboxes: Sandboxes;

  beforeEach(async () => {
    dir = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'asx-'));
    proxy = createServer((s) => s.on('error', () => {}).pipe(s));
    const socket = join(dir, 'host.sock');
    await new Promise<void>((resolve) => proxy.listen(socket, resolve));
    backend = new LocalBackend(join(dir, 'run'));
    calls = backend.calls;
    sandboxes = new Sandboxes(
      backend,
      {
        register: async () => {
          calls.push('register');
          return { socket, identifiers: { claude_kind: 'oauth' } };
        },
        unregister: async () => void calls.push('unregister'),
      },
      () => spawn('true'),
    );
  });
  afterEach(() => proxy.close());

  it('starts a runner behind its relay, and ends access before removing the sandbox', async () => {
    const running = await sandboxes.start(cell);
    expect(calls).toEqual(['register', 'create', 'runner']);
    expect(existsSync(join(dir, 'run/proxy.sock'))).toBe(true);
    await Promise.all([running.stop(), running.stop()]);
    expect(calls.slice(3)).toEqual(['unregister', 'destroy']);
    await expect.poll(() => existsSync(join(dir, 'run/proxy.sock'))).toBe(false);
  });

  it('removes the sandbox when its runner ends by itself', async () => {
    const { child } = await sandboxes.start(cell);
    child.stdin.end();
    await expect.poll(() => calls.slice(3)).toEqual(['unregister', 'destroy']);
  });

  it('leaves no registration or sandbox behind when a step fails', async () => {
    backend.failCreate = true;
    await expect(sandboxes.start(cell)).rejects.toThrow('SANDBOX_CREATE_FAILED');
    expect(calls).toEqual(['register', 'create', 'unregister', 'destroy']);
    await expect(sandboxes.start({ ...cell, task: '../x' })).rejects.toThrow('BAD_TASK');
  });

  it('removes what a crashed daemon left, but not what is in use', async () => {
    backend.boxes = new Set(['old', 'live']);
    expect(await sandboxes.reap(['live'])).toEqual(['old']);
    expect(await backend.list()).toEqual(['live']);
  });
});

it('gives the runner placeholders only', () => {
  const env = sandboxEnvironment(cell, { claude_kind: 'oauth' });
  expect(env.CLAUDE_CODE_OAUTH_TOKEN).toContain('anchi-placeholder');
  expect(env.GH_TOKEN).toContain('anchi-placeholder');
  expect(env.AWS_ACCESS_KEY_ID).toBeUndefined();
  expect(
    Object.keys(env).filter((k) => process.env[k] && env[k] === process.env[k] && k !== 'LANG'),
  ).toEqual([]);
  const auth = JSON.parse(codexPlaceholder('acct-1')) as { tokens: Record<string, string> };
  expect(auth.tokens.account_id).toBe('acct-1');
  expect(auth.tokens.access_token!.endsWith('.anchi-placeholder')).toBe(true);
});

describe('the sbx backend', () => {
  /** An `sbx` that records its arguments and answers from the environment of the test. */
  function fake(script: string): { bin: string; log: () => string[] } {
    const dir = mkdtempSync(join(tmpdir(), 'anchi-sbx-'));
    const bin = join(dir, 'sbx');
    const log = join(dir, 'log');
    writeFileSync(bin, `#!/bin/sh\necho "$*" >> '${log}'\n${script}\n`);
    chmodSync(bin, 0o755);
    return { bin, log: () => readFileSync(log, 'utf8').trim().split('\n') };
  }

  it('refuses to start while sandboxes could use the SSH agent', async () => {
    await expect(new SbxBackend(fake('echo true').bin).check()).rejects.toThrow(
      'SBX_SSH_AGENT_FORWARDING',
    );
    await new SbxBackend(fake('echo false').bin).check();
    // The setting is off but sbx's daemon has not restarted: the sandbox itself shows it.
    const stale = new SbxBackend(fake('case "$*" in *SSH_AUTH_SOCK*) exit 1;; esac').bin);
    await expect(stale.create('t')).rejects.toThrow('SBX_SSH_AGENT_FORWARDING');
    await expect(new SbxBackend('/nonexistent/sbx').check()).rejects.toThrow('SBX_UNAVAILABLE');
  });

  it('creates a sandbox with nothing shared and no network', async () => {
    const { bin, log } = fake('exit 0');
    await new SbxBackend(bin).create('dev');
    expect(log()[0]).toContain('create --name anchi-task-dev');
    for (const flag of ['--deny-network **', '--skills off', '--static-mcp none'])
      expect(log()[0]).toContain(flag);
    // No path after the agent: no directory of this computer is mounted.
    expect(log()[0]!.endsWith(' shell')).toBe(true);
  });

  it('lists only sandboxes it made', async () => {
    const rows = ['anchi-task-dev', 'anchi-mine', 'claude-work', 'anchi-task-../x'];
    const { bin } = fake(`echo '${JSON.stringify(rows.map((name) => ({ name })))}'`);
    expect(await new SbxBackend(bin).list()).toEqual(['dev']);
  });

  it('reports a sandbox that could not be removed', async () => {
    const { bin } = fake(
      `case "$*" in *rm*) exit 1;; *) echo '[{"name":"anchi-task-dev"}]';; esac`,
    );
    await expect(new SbxBackend(bin).destroy('dev')).rejects.toThrow('SANDBOX_REMOVE_FAILED');
    await new SbxBackend(bin).destroy('gone');
  });
});
