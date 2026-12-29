import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CellSession } from '../src/cell.ts';
import { collect, feed, Guest, GuestError, type GuestTransport } from '../src/guest.ts';
import { Readable } from 'node:stream';
import { hostExec, hostPaths } from '../src/host-placement.ts';
import {
  codexPlaceholder,
  type SandboxBackend,
  type SandboxCell,
  sandboxEnvironment,
  SbxBackend,
} from '../src/sandbox.ts';
import { hostRegistrar, SandboxCells } from '../src/sandbox-cells.ts';
import {
  sandboxSettings,
  sandboxSettingsInfo,
  writeSandboxSettings,
} from '../src/sandbox-settings.ts';
import { InstaboxBackend } from '../src/sandbox-instabox.ts';
import { downloadParts, sandboxTools, ToolCache } from '../src/sandbox-tools.ts';

const RELAY = fileURLToPath(new URL('../../cell-runner/src/relay-main.ts', import.meta.url));
const RUNNER = fileURLToPath(new URL('./fixtures/fake-runner.mjs', import.meta.url));
const TSX = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url));
const cell: SandboxCell = {
  task: 'dev',
  agent: 'dev-agent',
  runtime: 'claude-code',
  connectors: ['github'],
  ask: [],
};

/** Runs a "sandbox" as local processes in a directory: the real relay, and the fake runner. */
class LocalBackend implements SandboxBackend {
  readonly name = 'local';
  readonly arch = 'X64';
  readonly localTools = false;
  failCreate = false;
  failDestroy = false;
  failSave = false;
  slowSave = '';
  slowRestore = false;
  gone = false;
  constructor(
    private readonly dir: string,
    readonly calls: string[],
  ) {}
  home(id: string) {
    return join(this.dir, id, 'home');
  }
  async check() {}
  async create(id: string) {
    this.calls.push('create');
    if (this.failCreate) throw new Error('no room');
    mkdirSync(this.home(id), { recursive: true });
  }
  spawn(id: string, args: string[]) {
    const line = args.join(' ');
    if (line.includes('relay.mjs')) return spawn(TSX, [RELAY, join(this.dir, id, 'run')]);
    if (line.includes('runner.mjs')) {
      this.calls.push('runner');
      return spawn(process.execPath, [RUNNER], { env: { ...process.env, FAKE_MODE: 'ok' } });
    }
    if (line.includes('sha256sum')) return spawn('sh', ['-c', 'cat >/dev/null']);
    if (line.includes('-cz')) {
      this.calls.push('save');
      if (this.slowSave) return spawn('sh', ['-c', this.slowSave]);
      if (this.failSave) return spawn('sh', ['-c', 'echo part; exit 2']);
    }
    if (line.includes('tar -xz')) {
      this.calls.push('restore');
      if (this.slowRestore) return spawn('sh', ['-c', 'cat >/dev/null; sleep 1']);
    }
    // macOS's tar has no --sparse.
    const own = args.map((a) =>
      a.replaceAll('/home/agent', this.home(id)).replace(' --sparse', ''),
    );
    return spawn(own[0]!, own.slice(1));
  }
  async destroy(id: string) {
    this.calls.push('destroy');
    if (this.failDestroy) throw new Error('busy');
    void id;
  }
  async exists() {
    return !this.gone;
  }
}

describe('cells in sandboxes', () => {
  let proxy: Server;
  let dir: string;
  let calls: string[];
  let backend: LocalBackend;
  let guest: Guest;
  let cells: SandboxCells;
  let notices: string[];
  let deleted: Set<string>;
  let registered: SandboxCell[];
  const paths = () => hostPaths({ root: dir } as Parameters<typeof hostPaths>[0]);

  let keeps = true;
  const make = () =>
    new SandboxCells({
      paths: paths(),
      settings: { default: 'sbx', agents: {} },
      runnerDir: join(dir, 'runner'),
      backends: { sbx: backend },
      saveTimeoutMs: 5000,
      exists: (task) => !deleted.has(task),
      keeps: () => keeps,
      notice: (task, text) => void notices.push(`${task}: ${text}`),
      registrar: {
        register: async (c) => {
          calls.push('register');
          registered.push(c);
          return { socket: join(dir, 'host.sock'), identifiers: { claude_kind: 'oauth' } };
        },
        unregister: async () => void calls.push('unregister'),
      },
    });
  const start = (changes: Record<string, unknown> = {}) =>
    guest.startCell({
      ...cell,
      image: 'codex',
      hash: 'base',
      sandbox: 'cell',
      ...changes,
    } as Parameters<Guest['startCell']>[0]);
  const boxes = () => readdirSync(join(dir, 'boxes'));

  beforeEach(async () => {
    dir = realpathSync(
      mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'asx-')),
    );
    for (const name of ['host', 'runner', 'boxes']) mkdirSync(join(dir, name));
    for (const name of ['runner', 'mcp', 'relay'])
      writeFileSync(join(dir, `runner/${name}.mjs`), '');
    writeFileSync(paths().caBundle, 'ca');
    proxy = createServer((s) => s.on('error', () => {}).pipe(s));
    await new Promise<void>((resolve) => proxy.listen(join(dir, 'host.sock'), resolve));
    calls = [];
    notices = [];
    deleted = new Set();
    registered = [];
    backend = new LocalBackend(join(dir, 'boxes'), calls);
    cells = make();
    guest = new Guest({
      spawn: (args) => cells.start(args.slice(2)),
      exec: (args, stdin = '') =>
        hostExec(
          args,
          stdin,
          async (r) => {
            calls.push(r.op);
            return { clean: true, findings: [], files: 1 };
          },
          cells,
        ),
    } satisfies GuestTransport);
  });
  afterEach(() => proxy.close());

  it('runs a turn, and at the end cuts access, saves the home and removes the sandbox', async () => {
    const session = new CellSession('dev', start());
    await session.ready;
    expect(calls).toEqual(['register', 'create', 'runner']);
    const socket = join(dir, 'boxes', boxes()[0]!, 'run/proxy.sock');
    expect(existsSync(socket)).toBe(true);
    const events = [];
    for await (const e of session.run({ turn: 't1', input: 'hi', options: {} as never }))
      events.push(e);
    expect(events.length).toBeGreaterThan(0);
    session.close();
    await session.exited();
    expect(calls.slice(3)).toEqual(['unregister', 'save', 'destroy']);
    // The relay in the sandbox, a process of its own, removes its dead socket when its channel ends.
    await vi.waitFor(() => expect(existsSync(socket)).toBe(false), 5000);
    expect(await guest.listCells()).toEqual([]);
    expect(statSync(join(dir, 'host/homes/dev.tgz')).mode & 0o777).toBe(0o600);
  });

  it('gives a task its own home back, and no other task', async () => {
    const first = new CellSession('dev', start());
    await first.ready;
    writeFileSync(join(backend.home(boxes()[0]!), 'work/notes'), 'kept');
    mkdirSync(join(backend.home(boxes()[0]!), 'work/node_modules'));
    first.close();
    // The next turn may come while the old sandbox is still saving.
    const again = new CellSession('dev', start());
    await again.ready;
    const second = boxes().find((b) => existsSync(join(backend.home(b), 'work/notes')) && b)!;
    expect(boxes()).toHaveLength(2);
    expect(second).toBeDefined();
    const other = new CellSession('other', start({ task: 'other' }));
    await other.ready;
    const fresh = boxes().find((b) => b.startsWith('other'))!;
    expect(existsSync(join(backend.home(fresh), 'work/notes'))).toBe(false);
    const restored = boxes().filter((b) => existsSync(join(backend.home(b), 'work/notes')));
    expect(restored).toHaveLength(2);
    expect(
      restored.filter((b) => existsSync(join(backend.home(b), 'work/node_modules'))),
    ).toHaveLength(1);
    again.close();
    other.close();
    await Promise.all([again.exited(), other.exited()]);
    deleted.add('other');
    await cells.prune();
    expect(readdirSync(join(dir, 'host/homes'))).toEqual(['dev.tgz']);
  });

  it('saves again at the end what was written after a scan', async () => {
    const session = new CellSession('dev', start());
    await session.ready;
    expect((await guest.scan('dev')).clean).toBe(true);
    // Without a new turn: a process the agent left running.
    writeFileSync(join(backend.home(boxes()[0]!), 'work/later'), 'kept');
    session.close();
    await session.exited();
    expect(calls.slice(3)).toEqual(['save', 'sandbox.scan', 'unregister', 'save', 'destroy']);
    const names = execFileSync('tar', ['-tzf', join(dir, 'host/homes/dev.tgz')], {
      encoding: 'utf8',
    });
    expect(names).toContain('work/later');
    await expect(guest.scan('dev')).rejects.toThrow('CELL_NOT_RUNNING');
  });

  it('keeps a sandbox whose home could not be saved until it is, or the task is deleted', async () => {
    const session = new CellSession('dev', start());
    await session.ready;
    writeFileSync(join(backend.home(boxes()[0]!), 'work/only-copy'), 'x');
    backend.failSave = true;
    session.close();
    await session.exited();
    expect(calls.slice(3)).toEqual(['unregister', 'save']);
    expect(notices).toEqual([expect.stringMatching(/^dev: .*could not be saved/)]);
    // Neither a restart nor a follow-up may drop it or go on from an older home.
    cells = make();
    await guest.reap();
    await expect(new CellSession('dev', start()).ready).rejects.toThrow('SANDBOX_HOME_NOT_SAVED');
    expect(calls).not.toContain('destroy');
    expect(existsSync(join(dir, 'host/homes/dev.tgz'))).toBe(false);
    backend.failSave = false;
    const again = new CellSession('dev', start());
    await again.ready;
    expect(boxes().filter((b) => existsSync(join(backend.home(b), 'work/only-copy')))).toHaveLength(
      2,
    );
    backend.failSave = true;
    again.close();
    await again.exited();
    calls.length = 0;
    deleted.add('dev');
    await cells.prune();
    expect(readFileSync(join(dir, 'host/sandboxes.json'), 'utf8')).toBe('{}');
    expect(calls).toEqual(['destroy']);
  });

  it('keeps the old sandbox the latest when the one to follow it fails to start', async () => {
    const session = new CellSession('dev', start());
    await session.ready;
    backend.failDestroy = true;
    session.close();
    await session.exited();
    backend.failCreate = true;
    await expect(new CellSession('dev', start()).ready).rejects.toThrow('no room');
    writeFileSync(join(backend.home(boxes()[0]!), 'work/late'), 'x');
    backend.failCreate = backend.failDestroy = false;
    const again = new CellSession('dev', start());
    await again.ready;
    expect(boxes().filter((b) => existsSync(join(backend.home(b), 'work/late')))).toHaveLength(2);
    again.close();
    await again.exited();
  });

  it('leaves no sandbox running, and no task stuck, when its record cannot be written', async () => {
    const blocked = join(dir, 'host/sandboxes.json.new');
    mkdirSync(blocked);
    await expect(new CellSession('dev', start()).ready).rejects.toThrow('SANDBOX_START_FAILED');
    expect(calls).toEqual([]);
    rmSync(blocked, { recursive: true });
    // Now only the write that hands the task over fails.
    const spawnIn = backend.spawn.bind(backend);
    backend.spawn = (id, args) => {
      if (args.join(' ').includes('runner.mjs')) mkdirSync(blocked);
      return spawnIn(id, args);
    };
    await expect(new CellSession('dev', start()).ready).rejects.toThrow('SANDBOX_START_FAILED');
    expect(calls).toEqual(['register', 'create', 'runner', 'unregister', 'destroy']);
    rmSync(blocked, { recursive: true });
    backend.spawn = spawnIn;
    const again = new CellSession('dev', start());
    await again.ready;
    again.close();
    await again.exited();
  });

  it('saves again after a crash between the last save and the removal', async () => {
    const session = new CellSession('dev', start());
    await session.ready;
    backend.destroy = () => new Promise(() => {});
    session.close();
    await expect.poll(() => existsSync(join(dir, 'host/homes/dev.tgz'))).toBe(true);
    writeFileSync(join(backend.home(boxes()[0]!), 'work/late'), 'x');
    backend = new LocalBackend(join(dir, 'boxes'), calls);
    cells = make();
    await guest.reap();
    const again = new CellSession('dev', start());
    await again.ready;
    expect(boxes().filter((b) => existsSync(join(backend.home(b), 'work/late')))).toHaveLength(2);
    again.close();
    await again.exited();
  });

  it('stops setting up a sandbox when the task is cancelled', async () => {
    let created!: () => void;
    const creating = new Promise<void>((resolve) => (created = resolve));
    const create = backend.create.bind(backend);
    backend.create = async (id) => {
      await creating;
      await create(id);
    };
    const session = new CellSession('dev', start());
    session.ready.catch(() => {});
    await expect.poll(() => calls).toContain('register');
    session.close();
    created();
    await expect.poll(() => calls.at(-1)).toBe('destroy');
    expect(calls).toEqual(['register', 'create', 'unregister', 'destroy']);
    await expect.poll(() => readFileSync(join(dir, 'host/sandboxes.json'), 'utf8')).toBe('{}');
  });

  it.each([
    ['goes on sending', 'echo part; exec sleep 60'],
    ['closed its output', 'echo part; exec sleep 60 >&-'],
  ])('gives up a save that %s without ending, and keeps the sandbox', async (_how, command) => {
    const session = new CellSession('dev', start());
    await session.ready;
    backend.slowSave = command;
    session.close();
    await session.exited();
    expect(calls.slice(3)).toEqual(['unregister', 'save']);
    expect(notices.join()).toContain('it took too long');
    expect(readdirSync(join(dir, 'host/homes'))).toEqual([]);
  });

  describe('a task that does not keep its files', () => {
    beforeEach(() => void (keeps = false));
    afterEach(() => void (keeps = true));
    const homes = () =>
      existsSync(join(dir, 'host/homes')) ? readdirSync(join(dir, 'host/homes')) : [];

    it('goes with its sandbox, and the next one starts empty', async () => {
      const session = new CellSession('dev', start());
      await session.ready;
      expect(cells.discards('dev')).toBe(true);
      writeFileSync(join(backend.home(boxes()[0]!), 'left'), 'x');
      session.close();
      await session.exited();
      expect(calls.slice(3)).toEqual(['unregister', 'destroy']);
      expect(homes()).toEqual([]);
      expect(cells.saved('dev')).toBe(false);
      calls.length = 0;
      const again = new CellSession('dev', start());
      await again.ready;
      expect(calls).toEqual(['register', 'create', 'runner']);
      again.close();
      await again.exited();
    });

    it('is not saved after a crash either', async () => {
      const session = new CellSession('dev', start());
      await session.ready;
      calls.length = 0;
      cells = make();
      await guest.reap();
      await expect.poll(() => cells.left().length + cells.list().length).toBe(0);
      expect(calls).toEqual(['destroy']);
      expect(homes()).toEqual([]);
      session.close();
      await session.exited();
    });

    it('leaves nothing here after a scan', async () => {
      const session = new CellSession('dev', start());
      await session.ready;
      await guest.scan('dev');
      expect(calls.slice(-2)).toEqual(['save', 'sandbox.scan']);
      expect(homes()).toEqual([]);
      session.close();
      await session.exited();
    });

    it('goes on being saved when it was before', async () => {
      keeps = true;
      const first = new CellSession('dev', start());
      await first.ready;
      first.close();
      await first.exited();
      keeps = false;
      calls.length = 0;
      const second = new CellSession('dev', start());
      await second.ready;
      expect(cells.discards('dev')).toBe(false);
      second.close();
      await second.exited();
      expect(calls).toContain('restore');
      expect(calls.slice(-3)).toEqual(['unregister', 'save', 'destroy']);
      expect(homes()).toEqual(['dev.tgz']);
    });
  });

  it('says that a sandbox could not be removed, and tries again', async () => {
    const session = new CellSession('dev', start());
    await session.ready;
    backend.failDestroy = true;
    session.close();
    await session.exited();
    cells.reap();
    await expect.poll(() => calls.filter((c) => c === 'destroy')).toHaveLength(2);
    await expect.poll(async () => (await guest.listCells()).length).toBe(0);
    expect(notices).toEqual([expect.stringMatching(/^dev: .*could not be removed/)]);
    expect(cells.kept()).toEqual(['dev']);
    backend.failDestroy = false;
    const other = new CellSession('other', start({ task: 'other' }));
    await other.ready;
    cells.reap();
    await expect
      .poll(() => readFileSync(join(dir, 'host/sandboxes.json'), 'utf8'))
      .not.toContain('"dev"');
    expect(cells.kept()).toEqual([]);
    // One in use is left alone.
    expect((await guest.listCells()).map((c) => c.task)).toEqual(['other']);
    other.close();
    await other.exited();
  });

  it('does not retry a removal while the task is being continued', async () => {
    const session = new CellSession('dev', start());
    await session.ready;
    backend.failSave = true;
    session.close();
    await session.exited();
    backend.failSave = false;
    calls.length = 0;
    const again = new CellSession('dev', start());
    cells.reap();
    await expect.poll(() => calls).toContain('save');
    cells.reap();
    await again.ready;
    expect(calls).toEqual(['save', 'destroy', 'register', 'create', 'restore', 'runner']);
    again.close();
    await again.exited();
  });

  it('says so too when a restart cannot remove a sandbox', async () => {
    const session = new CellSession('dev', start());
    await session.ready;
    backend.failDestroy = true;
    cells = make();
    await guest.reap();
    await expect
      .poll(() => notices)
      .toEqual([expect.stringMatching(/^dev: .*could not be removed/)]);
    session.close();
    await session.exited();
  });

  it('removes the sandbox of a task that is deleted during its last save', async () => {
    const session = new CellSession('dev', start());
    await session.ready;
    backend.slowSave = 'echo part; exec sleep 60';
    session.close();
    await expect.poll(() => calls).toContain('save');
    deleted.add('dev');
    await cells.prune();
    expect(calls.slice(3)).toEqual(['unregister', 'save', 'destroy']);
    expect(cells.left()).toEqual([]);
    expect(readdirSync(join(dir, 'host/homes'))).toEqual([]);
  });

  it('deletes the older home of a task deleted while its last save failed', async () => {
    const first = new CellSession('dev', start());
    await first.ready;
    first.close();
    await first.exited();
    expect(readdirSync(join(dir, 'host/homes'))).toEqual(['dev.tgz']);
    const second = new CellSession('dev', start());
    await second.ready;
    calls.length = 0;
    backend.slowSave = 'sleep 0.3; exit 1';
    second.close();
    await expect.poll(() => calls).toContain('save');
    deleted.add('dev');
    await second.exited();
    expect(readdirSync(join(dir, 'host/homes'))).toEqual([]);
  });

  it("registers a sandbox with its step's access", async () => {
    const access = { levels: { github: 'comment' as const }, commentOn: 'acme/app#12' };
    const session = new CellSession('dev', start({ connectors: ['github'], access }));
    await session.ready;
    expect(registered[0]).toMatchObject({ connectors: ['github'], access });
    const sent: unknown[] = [];
    await hostRegistrar({ call: async (r) => void sent.push(r) }).register(registered[0]!);
    expect(sent).toEqual([
      expect.objectContaining({ access: { github: 'comment' }, comment_on: 'acme/app#12' }),
    ]);
    session.close();
    await session.exited();
  });

  it('deletes the home a scan was saving when its task was deleted', async () => {
    const session = new CellSession('dev', start());
    await session.ready;
    const scan = guest.scan('dev').catch(() => {});
    deleted.add('dev');
    session.close();
    await Promise.all([scan, cells.prune(), session.exited()]);
    expect(readdirSync(join(dir, 'host/homes'))).toEqual([]);
  });

  it('goes on when a home cannot be deleted', async () => {
    // A directory: rm refuses it without `recursive`, for every user.
    mkdirSync(join(dir, 'host/homes/old.tgz'), { recursive: true });
    writeFileSync(join(dir, 'host/homes/other.tgz'), 'x');
    deleted.add('old').add('other');
    await cells.prune();
    expect(readdirSync(join(dir, 'host/homes'))).toEqual(['old.tgz']);
  });

  it('keeps the sandboxes it is told to when it reaps', async () => {
    writeFileSync(
      join(dir, 'host/sandboxes.json'),
      JSON.stringify({ 'dev-1': { task: 'dev', backend: 'sbx', unsaved: false } }),
    );
    expect(await guest.reap(['dev'])).toEqual([]);
    expect(await guest.reap()).toEqual(['dev']);
  });

  it('lists the sandbox of a deleted task until it can be removed', async () => {
    const session = new CellSession('dev', start());
    await session.ready;
    backend.failDestroy = true;
    session.close();
    await session.exited();
    deleted.add('dev');
    await cells.prune();
    expect(cells.left()).toEqual([`sbx: anchi-task-${boxes()[0]}`]);
    backend.failDestroy = false;
    calls.length = 0;
    cells.reap();
    await expect.poll(() => cells.left()).toEqual([]);
    expect(calls).toEqual(['destroy']);
  });

  it('stops a cell that is still starting', async () => {
    backend.slowRestore = true;
    writeFileSync(join(mkdirSync(join(dir, 'host/homes'), { recursive: true })!, 'dev.tgz'), 'x');
    const session = new CellSession('dev', start());
    session.ready.catch(() => {});
    await expect.poll(() => calls).toContain('restore');
    await cells.stop('dev');
    expect(calls).not.toContain('runner');
    expect(calls).toContain('destroy');
  });

  it('goes on without a sandbox that is gone', async () => {
    const session = new CellSession('dev', start());
    await session.ready;
    backend.failSave = true;
    backend.gone = true;
    session.close();
    await session.exited();
    expect(readFileSync(join(dir, 'host/sandboxes.json'), 'utf8')).toBe('{}');
  });

  it('leaves nothing behind when a step fails, and saves no empty home', async () => {
    backend.failCreate = true;
    const session = new CellSession('dev', start());
    await expect(session.ready).rejects.toThrow('SANDBOX_START_FAILED:no room');
    expect(calls).toEqual(['register', 'create', 'unregister', 'destroy']);
    expect(readFileSync(join(dir, 'host/sandboxes.json'), 'utf8')).toBe('{}');
  });

  it('refuses what a sandbox cannot give an agent', async () => {
    for (const [changes, code] of [
      [{ connectors: ['slack', 'gmail'] }, 'SANDBOX_CONNECTOR_UNSUPPORTED:gmail'],
      [{ runtime: 'hermes' }, 'SANDBOX_RUNTIME_UNSUPPORTED'],
      [{ hash: '0123456789abcdef' }, 'SANDBOX_IMAGE_UNSUPPORTED'],
      [{ sandbox: 'codex-workspace-write' }, 'SANDBOX_MODE_UNSUPPORTED'],
    ] as const)
      await expect(new CellSession('dev', start(changes)).ready).rejects.toThrow(code);
    expect(calls).toEqual([]);
  });

  it('after a crash saves the home and removes the sandboxes it had written down', async () => {
    const session = new CellSession('dev', start());
    await session.ready;
    writeFileSync(join(backend.home(boxes()[0]!), 'work/wip'), 'unsaved');
    calls.length = 0;
    cells = make();
    expect(await guest.reap()).toEqual(['dev']);
    const again = new CellSession('dev', start());
    await again.ready;
    expect(calls.slice(0, 3)).toEqual(['save', 'destroy', 'register']);
    const box = boxes().find(
      (b) => b !== undefined && existsSync(join(backend.home(b), 'work/wip')),
    );
    expect(box).toBeDefined();
    again.close();
    session.close();
    await Promise.all([again.exited(), session.exited()]);
  });

  it('remembers a sandbox it could not remove', async () => {
    const session = new CellSession('dev', start());
    await session.ready;
    backend.failDestroy = true;
    session.close();
    await session.exited();
    // It is still running, and a process in it still writes; the follow-up has that too.
    writeFileSync(join(backend.home(boxes()[0]!), 'work/late'), 'x');
    const again = new CellSession('dev', start());
    await again.ready;
    expect(boxes().filter((b) => existsSync(join(backend.home(b), 'work/late')))).toHaveLength(2);
    // Continuing the task does not hide the old sandbox.
    const records = () =>
      Object.values(JSON.parse(readFileSync(join(dir, 'host/sandboxes.json'), 'utf8')) as object);
    expect(records()).toEqual([
      { task: 'dev', backend: 'sbx', unsaved: false },
      { task: 'dev', backend: 'sbx', unsaved: true },
    ]);
    backend.failDestroy = false;
    again.close();
    await again.exited();
    calls.length = 0;
    await guest.reap();
    await expect.poll(records).toEqual([]);
    // The follow-up took over; saving the old one now would undo the later turn.
    expect(calls).toEqual(['destroy']);
  });

  it('after a crash while a sandbox was starting keeps the home saved before', async () => {
    mkdirSync(join(dir, 'host/homes'));
    writeFileSync(join(dir, 'host/homes/dev.tgz'), 'earlier work');
    backend.create = () => new Promise(() => {});
    start();
    await expect.poll(() => existsSync(join(dir, 'host/sandboxes.json'))).toBe(true);
    calls.length = 0;
    cells = make();
    expect(await guest.reap()).toEqual(['dev']);
    await expect.poll(() => calls).toEqual(['destroy']);
    expect(readFileSync(join(dir, 'host/homes/dev.tgz'), 'utf8')).toBe('earlier work');
  });

  it('keeps runtime logins in the vault only while sandboxes are on', async () => {
    const sent: unknown[] = [];
    const run = (args: string[], stdin: string, on: boolean) =>
      hostExec(
        ['/usr/bin/python3', ...args],
        stdin,
        async (r) => {
          sent.push(r);
          return { claude: { configured: true }, codex: { configured: true, account_id: 'a' } };
        },
        on ? cells : undefined,
      );
    const login = JSON.stringify({ token: 'tok', expires_at: 9 });
    expect((await run(['/x/claude_admin.py', 'import-token'], login, false)).code).toBe(1);
    expect(sent).toEqual([]);
    expect((await run(['/x/claude_admin.py', 'import-token'], login, true)).code).toBe(0);
    expect(sent).toEqual([{ op: 'runtimes.importClaude', value: 'tok', expires_at: 9 }]);
    const status = await run(['/x/codex_admin.py', 'status'], '', true);
    expect(JSON.parse(status.stdout)).toEqual({ configured: true, account_id: 'a' });
  });

  it('keeps skills to their own directory', async () => {
    await guest.setSkills('dev-agent', {
      'skills/a/SKILL.md': Buffer.from('x').toString('base64'),
    });
    expect(existsSync(join(dir, 'host/skills/dev-agent/skills/a/SKILL.md'))).toBe(true);
    for (const path of ['../x', 'skills/a/../../../x', 'skills/a//x', '/etc/x'])
      await expect(guest.setSkills('dev-agent', { [path]: '' })).rejects.toThrow('BAD_SKILL_PATH');
  });
});

it('reads the sandboxes setting, and refuses one it does not know', () => {
  expect(sandboxSettings(undefined)).toBeUndefined();
  expect(sandboxSettings('sbx')).toEqual({ default: 'sbx', agents: {} });
  expect(sandboxSettings({ default: 'sbx', agents: { review: 'instabox' } })).toEqual({
    default: 'sbx',
    agents: { review: 'instabox' },
  });
  for (const bad of ['docker', { agents: {} }, { default: 'sbx', agents: { a: 'x' } }])
    expect(() => sandboxSettings(bad)).toThrow('sandboxes must be');
});

it('sends task agents to the cloud and keeps agents on this computer', () => {
  const root = mkdtempSync(join(tmpdir(), 'places-'));
  const cells = new SandboxCells({
    paths: { root, state: root } as never,
    settings: sandboxSettings({ cloud: 'instabox', taskAgents: 'remote' })!,
    isRole: (id) => id !== 'lead',
    registrar: {} as never,
    place: (task) => (task === 'far' ? 'remote' : undefined),
  });
  // A role made later goes there too.
  expect(['dev', 'my-own', 'lead'].map((id) => cells.defaultPlace(id))).toEqual([
    'remote',
    'remote',
    'local',
  ]);
  // On, but by the conductor's choice only.
  cells.configure(sandboxSettings({ cloud: 'instabox', taskAgents: 'local' })!);
  expect(cells.places()).toEqual(['local', 'remote']);
  expect([cells.defaultPlace('dev'), cells.backendOf('far', 'dev')]).toEqual(['local', 'instabox']);
  // Turned off: nothing new is billed, whatever was chosen before.
  cells.configure(sandboxSettings({ taskAgents: 'local' })!);
  expect(cells.places()).toEqual(['local']);
  expect(cells.backendOf('far', 'dev')).toBe('sbx');
  for (const bad of [
    { taskAgents: 'remote' },
    { cloud: 'docker' },
    { cloud: 'instabox', taskAgents: 'elsewhere' },
    { cloud: 'instabox', agents: {} },
  ])
    expect(() => sandboxSettings(bad), JSON.stringify(bad)).toThrow('settings.yaml: sandboxes');
});

it('writes the sandboxes setting and leaves every other line of the file alone', () => {
  const root = mkdtempSync(join(tmpdir(), 'settings-'));
  const file = join(root, 'settings.yaml');
  const layout = { root } as never;
  const on = { cloud: 'instabox', taskAgents: 'remote' };
  const line = 'sandboxes: { cloud: instabox, taskAgents: remote }\n';
  writeSandboxSettings(layout, on);
  expect(readFileSync(file, 'utf8')).toBe(line);
  const old = 'sandboxes:\n  default: sbx\n  agents: # by id\n    dev: instabox\n';
  for (const [before, after] of [
    [`# mine\nmaxCells:   3\n${old}\n# more\nhighRisk: {disable: []}\n`, null],
    [`maxCells: 3\n${old}`, `maxCells: 3\n${line}`],
    ['sandboxes: sbx # local\nmaxCells: 3', `${line.trim()} # local\nmaxCells: 3`],
    ['maxCells: 3', `maxCells: 3\n${line}`],
    ['sandboxes:\nmaxCells: 3\n', `${line}maxCells: 3\n`],
  ] as const) {
    writeFileSync(file, before);
    writeSandboxSettings(layout, on);
    const now = readFileSync(file, 'utf8');
    if (after) expect(now, before).toBe(after);
    else {
      expect(now).toContain('# mine\nmaxCells:   3\n');
      expect(now).toContain('# more\nhighRisk: {disable: []}\n');
    }
    expect(sandboxSettings(parseYaml(now).sandboxes)).toEqual(sandboxSettings(on));
  }
  for (const [text, choice] of [
    ['a: [', on],
    ['- a\n', on],
    ['maxCells: 3\n', { cloud: null, taskAgents: 'remote' }],
    ['maxCells: 3\n', { cloud: 'docker', taskAgents: 'local' }],
    ['maxCells: 3\n', { ...on, default: 'sbx' }],
  ] as const) {
    writeFileSync(file, text);
    expect(() => writeSandboxSettings(layout, choice)).toThrow();
    expect(readFileSync(file, 'utf8')).toBe(text);
  }
});

it('says what the older forms of the setting mean', () => {
  const info = (setting: unknown) => sandboxSettingsInfo(sandboxSettings(setting), ['a', 'b']);
  expect(info(undefined)).toMatchObject({ on: false, cloud: null });
  expect(info('sbx')).toMatchObject({ on: true, cloud: null, taskAgents: 'local' });
  expect(info('instabox')).toMatchObject({ taskAgents: 'remote', agentsInCloud: true });
  const agents = { a: 'instabox', b: 'instabox' };
  expect(info({ default: 'sbx', agents })).toMatchObject({
    cloud: 'instabox',
    taskAgents: 'remote',
    exceptions: ['a', 'b'],
  });
  expect(info({ default: 'sbx', agents: { a: 'instabox' } }).taskAgents).toBeNull();
});

it('runs a task in the place chosen for it, if the settings name that place', () => {
  const root = mkdtempSync(join(tmpdir(), 'places-'));
  const cells = (setting: unknown) =>
    new SandboxCells({
      paths: { root, state: root } as never,
      settings: sandboxSettings(setting)!,
      registrar: {} as never,
      place: (task) => (task === 'near' ? 'local' : task === 'far' ? 'remote' : undefined),
    });
  const both = cells({ default: 'sbx', agents: { dev: 'instabox' } });
  expect(both.places()).toEqual(['local', 'remote']);
  expect([both.defaultPlace('dev'), both.defaultPlace('lead')]).toEqual(['remote', 'local']);
  expect(['near', 'far', 'any'].map((t) => both.backendOf(t, 'dev'))).toEqual([
    'sbx',
    'instabox',
    'instabox',
  ]);
  expect([both.remote('near', 'dev'), both.remote('far', 'lead')]).toEqual([false, true]);
  // Never a machine that costs money when the user has not turned it on.
  const local = cells('sbx');
  expect(local.places()).toEqual(['local']);
  expect(local.backendOf('far', 'dev')).toBe('sbx');
  // One that exists is where it is.
  writeFileSync(
    join(root, 'sandboxes.json'),
    JSON.stringify({ 'far-1': { task: 'far', backend: 'instabox', unsaved: false } }),
  );
  expect(local.remote('far', 'dev')).toBe(true);
});

it('says for each place whether it can make sandboxes now, and what to do if not', async () => {
  const root = mkdtempSync(join(tmpdir(), 'places-'));
  const cells = new SandboxCells({
    paths: { root, state: root } as never,
    settings: { default: 'sbx', agents: { dev: 'instabox', lead: 'sbx' } },
    registrar: {} as never,
    backends: {
      sbx: { check: async () => {} } as never,
      instabox: {
        check: () => Promise.reject(new GuestError('INSTABOX_SIGNED_OUT')),
      } as never,
    },
  });
  expect(await cells.status()).toEqual([
    { place: 'local', backend: 'sbx', default: true, agents: ['lead'] },
    {
      place: 'remote',
      backend: 'instabox',
      default: false,
      agents: ['dev'],
      problem: 'instabox is not signed in; run `instabox login`',
      signedOut: true,
    },
  ]);
});

it('pins every tool, and keeps no archive with another checksum', async () => {
  for (const runtime of ['claude-code', 'codex'] as const)
    for (const arch of ['ARM64', 'X64'] as const)
      expect(sandboxTools(runtime, arch)).toHaveLength(2);
  const dir = mkdtempSync(join(tmpdir(), 'anchi-tools-'));
  const tools = sandboxTools('codex', 'X64');
  const cache = new ToolCache(dir, async () => Buffer.from('other'));
  await expect(cache.ensure(tools)).rejects.toThrow('SANDBOX_TOOL_CHECKSUM');
  expect(readdirSync(dir)).toEqual([]);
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

it('lets the linked GitHub account author commits, and the agent commit them', () => {
  const who = { github_login: 'octo', github_id: '42', github_name: 'Octo Cat' };
  const env = (ids: Record<string, string>, connectors = ['github']) => {
    const e = sandboxEnvironment({ ...cell, connectors }, { claude_kind: 'oauth', ...ids });
    expect(e.GIT_COMMITTER_EMAIL).toBe('dev-agent@agents.anchi.invalid');
    return `${e.GIT_AUTHOR_NAME} <${e.GIT_AUTHOR_EMAIL}>`;
  };
  expect(env(who)).toBe('Octo Cat <42+octo@users.noreply.github.com>');
  const agent = 'dev-agent (Anchi agent) <dev-agent@agents.anchi.invalid>';
  expect(env({})).toBe(agent);
  expect(env(who, [])).toBe(agent);
  for (const bad of [
    { github_login: '$(id)' },
    { github_login: 'a'.repeat(40) },
    { github_id: '0' },
    { github_id: '4 2' },
    { github_name: 'A\nB' },
    { github_name: '<x>' },
    { github_name: 'x ${HOME}' },
    { github_name: '' },
  ])
    expect(env({ ...who, ...bad }), JSON.stringify(bad)).toBe(agent);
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
    await expect(stale.create('t', [])).rejects.toThrow('SBX_SSH_AGENT_FORWARDING');
    await expect(new SbxBackend('/nonexistent/sbx').check()).rejects.toThrow('SBX_UNAVAILABLE');
  });

  it('tells an ended login from other failures, whatever it was doing', async () => {
    const out = "printf 'error: not signed in to Docker\\n  try: sbx login\\n' >&2; exit 1";
    const sbx = new SbxBackend(fake(out).bin);
    for (const act of [
      () => sbx.check(),
      () => sbx.create('t', []),
      () => sbx.destroy('t'),
      () => sbx.exists('t'),
    ])
      await expect(act()).rejects.toMatchObject({ code: 'SBX_SIGNED_OUT' });
    const other = new SbxBackend(fake('echo "error: no daemon" >&2; exit 1').bin);
    await expect(other.check()).rejects.toMatchObject({ code: 'SBX_UNAVAILABLE' });
    for (const [code, what] of [
      [3, 'INSTABOX_SIGNED_OUT'],
      [75, 'INSTABOX_UNAVAILABLE'],
    ] as const)
      await expect(
        new InstaboxBackend(tmpdir(), fake(`exit ${code}`).bin).check(),
      ).rejects.toMatchObject({ code: what });
  });

  it('creates a sandbox with nothing shared and no network', async () => {
    const { bin, log } = fake('exit 0');
    await new SbxBackend(bin).create('dev', []);
    expect(log()[0]).toContain('create --name anchi-task-dev');
    for (const flag of ['--deny-network **', '--skills off', '--static-mcp none'])
      expect(log()[0]).toContain(flag);
    // No path after the agent: no directory of this computer is mounted.
    expect(log()[0]!.endsWith(' shell')).toBe(true);
  });

  it('reports a sandbox that could not be removed', async () => {
    const { bin } = fake(
      `case "$*" in *rm*) exit 1;; *) echo '[{"name":"anchi-task-dev"}]';; esac`,
    );
    await expect(new SbxBackend(bin).destroy('dev')).rejects.toThrow('SANDBOX_REMOVE_FAILED');
    await new SbxBackend(bin).destroy('gone');
  });
});

it('replaces a registration that an earlier sandbox of the task left', async () => {
  const ops: string[] = [];
  const registrar = hostRegistrar({
    call: async (r: { op: string }) => {
      ops.push(r.op);
      if (ops.length === 1) throw new Error('SANDBOX_EXISTS');
      return { socket: '/s', identifiers: {} };
    },
  } as never);
  expect((await registrar.register(cell as never)).socket).toBe('/s');
  expect(ops).toEqual(['sandbox.register', 'sandbox.unregister', 'sandbox.register']);
});

describe('commands that do not end', () => {
  const sh = (line: string) => spawn('sh', ['-c', line]);

  it('are given up at the time limit, even when a child of theirs holds the output', async () => {
    const r = await collect(sh('echo part; sleep 30 & sleep 30'), '', 300);
    expect(r.code).toBe(-1);
    expect(r.stdout).toContain('part');
  });

  it('are given up while they are sent a file, or after it', async () => {
    const big = () => Readable.from([Buffer.alloc(4 << 20)]);
    await expect(feed(sh('sleep 30 & sleep 30'), big(), 300)).rejects.toThrow('too long');
    await expect(feed(sh('cat >/dev/null; sleep 30'), big(), 300)).rejects.toThrow('too long');
    expect((await feed(sh('cat >/dev/null'), big(), 5000)).code).toBe(0);
    expect(await feed(sh('echo no >&2; exit 3'), big(), 5000)).toMatchObject({
      code: 3,
      stderr: 'no\n',
    });
  });
});

it('downloads one tool at a time and once, also for tasks that start together', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'anchi-tools-'));
  const tool = (name: string) => ({
    name,
    version: '1',
    url: name,
    sha256: createHash('sha256').update(name).digest('hex'),
  });
  let active = 0;
  const asked: string[] = [];
  const cache = new ToolCache(dir, async (url) => {
    asked.push(url);
    expect(++active).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active--;
    if (asked.length === 1) throw new Error('offline');
    return Buffer.from(url);
  });
  const tools = [tool('node'), tool('codex')] as never;
  const [first, ...rest] = [cache.ensure(tools), cache.ensure(tools), cache.ensure(tools)];
  await expect(first).rejects.toThrow('offline');
  await Promise.all(rest);
  expect(asked).toEqual(['node', 'node', 'codex']);
  rmSync(dir, { recursive: true });
});

it('downloads in ranges, goes on where a part broke off, and copes without ranges', async () => {
  const file = randomBytes(9 * 1024 * 1024 + 5);
  let ranges = true;
  let broken = 0;
  const asked: number[] = [];
  const server = createHttpServer((req, res) => {
    const m = ranges ? /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '') : null;
    if (!m) return void res.end(file);
    const [from, to] = [Number(m[1]), Number(m[2])];
    asked.push(from);
    res.writeHead(206, { 'content-range': `bytes ${from}-${to}/${file.length}` });
    if (from === 4 * 1024 * 1024 && !broken++)
      return void res.write(file.subarray(from, from + 1_000_000), () =>
        setTimeout(() => res.destroy(), 100),
      );
    res.end(file.subarray(from, to + 1));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  try {
    expect((await downloadParts(url, 1e8, 'T')).equals(file)).toBe(true);
    // The probe, three parts, and the rest of the broken one.
    expect(asked).toHaveLength(5);
    expect(asked.at(-1)! % (4 * 1024 * 1024)).toBeGreaterThan(0);
    await expect(downloadParts(url, 1000, 'T')).rejects.toThrow('too large');
    ranges = false;
    expect((await downloadParts(url, 1e8, 'T')).equals(file)).toBe(true);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

describe('the instabox backend', () => {
  function fake(token: object, secrets: object[] = []) {
    const dir = mkdtempSync(join(tmpdir(), 'anchi-ibx-'));
    const script = (name: string, body: string) => {
      writeFileSync(join(dir, name), `#!/bin/sh\necho "${name} $*" >> '${dir}/log'\n${body}\n`);
      chmodSync(join(dir, name), 0o755);
      return join(dir, name);
    };
    const bin = script(
      'instabox',
      `case "$1" in ssh-token) echo '${JSON.stringify(token)}';; secrets) echo '${JSON.stringify({ items: secrets })}';; rm) exit 4;; esac`,
    );
    const backend = new InstaboxBackend(join(dir, 'conf'), bin, script('ssh', 'cat >/dev/null'));
    return { dir, backend, log: () => readFileSync(join(dir, 'log'), 'utf8') };
  }
  const access = { token: 'tok_0123456789', host: 'ssh.example.com', port: 22 };

  it('keeps the SSH token out of process arguments and gives the box no secrets', async () => {
    const { dir, backend, log } = fake(access);
    await backend.create('dev', [], cell);
    expect(log()).toContain('--secrets none --no-vault');
    expect(log()).toContain('--delete-after 24h');
    expect(log()).not.toContain(access.token);
    const file = join(dir, 'conf/anchi-task-dev.conf');
    expect(readFileSync(file, 'utf8')).toContain(`User ${access.token}`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    await backend.destroy('dev');
    expect(existsSync(file)).toBe(false);
  });

  it('selects the read-only GitHub token only for GitHub agents, and only a safe one', async () => {
    const secret = { name: 'ANCHI_GITHUB_READ', delivery: 'proxy', hosts: ['github.com'] };
    const selected = async (stored: object, connectors: string[]) => {
      const { backend, log } = fake(access, [stored]);
      await backend.create('dev', [], { ...cell, connectors });
      return /--secrets (\S+)/.exec(log())![1];
    };
    expect(await selected(secret, ['github'])).toBe('ANCHI_GITHUB_READ');
    expect(await selected(secret, ['linear'])).toBe('none');
    expect(await selected({ ...secret, delivery: 'direct' }, ['github'])).toBe('none');
    expect(await selected({ ...secret, hosts: ['*'] }, ['github'])).toBe('none');
    expect(await selected({ ...secret, hosts: ['github.com', 'x.example'] }, ['github'])).toBe(
      'none',
    );
    expect(await selected({ ...secret, name: 'OTHER' }, ['github'])).toBe('none');
  });

  it('runs the relay on the box, not in the container', async () => {
    const { backend, log } = fake(access);
    const child = backend.relay('dev', ['slack']);
    child.stdin.end();
    await new Promise((resolve) => child.on('close', resolve));
    expect(log()).toContain('ANCHI_DIRECT=.');
    expect(log()).not.toContain('docker exec');
  });

  it('quotes what it runs in the container', async () => {
    const { backend, log } = fake(access);
    const child = backend.spawn('dev', ['echo', "a'b; id"], 'agent');
    child.stdin.end();
    await new Promise((resolve) => child.on('close', resolve));
    expect(log()).toContain(`docker exec -i -u agent anchi-cell 'echo' 'a'\\''b; id'`);
  });

  it('refuses SSH access that would add configuration', async () => {
    const { backend } = fake({ ...access, host: 'x\nProxyCommand id' });
    await expect(backend.create('dev', [], cell)).rejects.toThrow('SANDBOX_CREATE_FAILED');
  });
});
