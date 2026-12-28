import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  copyFileSync,
  cpSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ControlClient } from '@anchi/host-services/client';
import { abandon, feed, GuestError, NAME, within } from './guest.ts';
import { REPO_ROOT } from './host.ts';
import { HOST_SERVICE_CONNECTORS } from '@anchi/core';
import type { SandboxPlaceStatus } from '@anchi/protocol';
import { startHint } from './cell.ts';
import { type HostPaths, PROXY_CONNECTORS } from './host-placement.ts';
import {
  type RunningSandbox,
  type SandboxBackend,
  type SandboxCell,
  type SandboxRegistrar,
  SbxBackend,
  startSandbox,
  STEP_MS,
} from './sandbox.ts';
import { InstaboxBackend } from './sandbox-instabox.ts';
import { sandboxTools, ToolCache } from './sandbox-tools.ts';

/**
 * The cell commands of a daemon without a guest, carried out in sandboxes made per task: what
 * `anchi-cell start|list|reap|stop|skills|purge-agent|audit` do on a server. There are no images
 * to build: a sandbox gets its tools when it starts, and an agent with its own image is refused.
 */

export const BACKENDS = ['sbx', 'instabox'] as const;
export type BackendName = (typeof BACKENDS)[number];

/** `sandboxes` in ~/.anchi/settings.yaml: a backend, or a default with exceptions per agent. */
export interface SandboxSettings {
  default: BackendName;
  agents: Record<string, BackendName>;
}

/** Where a sandbox runs, as conductors name it: on this computer, or on a remote machine. */
export const PLACES = ['local', 'remote'] as const;
export type SandboxPlace = (typeof PLACES)[number];
const placeOf = (backend: BackendName): SandboxPlace =>
  backend === 'instabox' ? 'remote' : 'local';

/** Undefined when the user has not turned sandboxes on; a setting it cannot read throws. */
export function sandboxSettings(value: unknown): SandboxSettings | undefined {
  if (value === undefined || value === null || value === false) return undefined;
  const backend = (v: unknown): BackendName => {
    if (BACKENDS.includes(v as BackendName)) return v as BackendName;
    throw new Error(`settings.yaml: sandboxes must be ${BACKENDS.join(' or ')}`);
  };
  if (typeof value === 'string') return { default: backend(value), agents: {} };
  const { default: fallback, agents } = value as { default?: unknown; agents?: unknown };
  return {
    default: backend(fallback),
    agents: Object.fromEntries(
      Object.entries((agents ?? {}) as Record<string, unknown>).map(([id, v]) => [id, backend(v)]),
    ),
  };
}

/** From nothing, a remote sandbox builds its image; the cell's runner answers only after that. */
export const SANDBOX_START_MS = 15 * 60_000;
/** A home that takes longer is not saved: it can hold far more than its archive's size says. */
const HOME_SAVE_MS = 10 * 60_000;
const HOME_MAX_BYTES = 1024 * 1024 * 1024;
const AUDIT_MAX_ROWS = 2000;
const SKILLS_MAX = 6 * 1024 * 1024;
const SKILL_PATH =
  /^(\.claude-plugin\/plugin\.json|skills\/[a-z0-9][a-z0-9-]{0,39}\/[A-Za-z0-9._ /-]{1,200})$/;
/** Made again by the tools that own them, or written by Anchi at every start. */
const NOT_SAVED = [
  './.cache',
  './.npm',
  './.docker',
  './.cargo/registry',
  './.codex/auth.json',
  './.codex/config.toml',
  './.codex/skills',
  'node_modules',
];

/** A process-like handle on a cell whose sandbox is still being made. */
class CellChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  private killed_ = false;
  onKill?: () => void;

  kill(): boolean {
    this.killed_ = true;
    this.onKill?.();
    return true;
  }

  get killed(): boolean {
    return this.killed_;
  }

  /** Nobody waits for this cell any more: it was killed, or its input was closed. */
  get cancelled(): boolean {
    return this.killed_ || this.stdin.writableEnded;
  }

  /** Emitted once its output was read, as `close` is for a process. */
  finish(code: number): void {
    this.exitCode = code;
    this.stderr.end();
    this.stdout.end();
    this.stdout.resume();
    setImmediate(() => this.emit('close', code, null));
  }
}

interface Box {
  id: string;
  backend: SandboxBackend;
  saving?: Promise<void>;
}

interface Live extends Box {
  agent: string;
  running?: RunningSandbox;
  /** Its home is saved at the end; false: it goes with the sandbox. */
  keep?: boolean;
  /** Ends a start that is still under way. */
  cancel?: () => void;
  /** Resolves when the sandbox is gone. */
  closed: Promise<void>;
}

/** What is needed to find a sandbox again after a crash. */
interface Trace {
  task: string;
  backend: BackendName;
  /**
   * Its home is the task's latest work, to be saved before it is removed, even if it was saved
   * already: processes in it may have written since. Not before the runner started: until then
   * the home may not have been put back, and saving it would replace the task's work with
   * nothing. Not once a later sandbox of the task has taken over. Never for a task that does
   * not keep its files.
   */
  unsaved: boolean;
}

export interface SandboxCellsOptions {
  paths: HostPaths;
  settings: SandboxSettings;
  registrar: SandboxRegistrar;
  log?: (line: string) => void;
  /** Tells the user something in the task's transcript. */
  notice?: (task: string, text: string) => void;
  /** Whether a task still exists: the files of one that was deleted are not saved. */
  exists?: (task: string) => boolean;
  /** What `kept` answers may have changed. */
  changed?: () => void;
  /** The place chosen for a task when it was made; by default its agent's in the settings. */
  place?: (task: string) => SandboxPlace | undefined;
  /** Whether a task's home is saved when its sandbox ends (default: it is). */
  keeps?: (task: string) => boolean;
  saveTimeoutMs?: number;
  /** Replaced by tests. */
  backends?: Partial<Record<BackendName, SandboxBackend>>;
  runnerDir?: string;
  cache?: ToolCache;
}

export class SandboxCells {
  private readonly live = new Map<string, Live>();
  private readonly cache: ToolCache;
  private readonly backends: Record<BackendName, SandboxBackend>;
  private readonly log: (line: string) => void;
  private readonly runnerDir: string;
  private readonly exists: (task: string) => boolean;

  constructor(private readonly opts: SandboxCellsOptions) {
    const { paths } = opts;
    this.log = opts.log ?? (() => {});
    this.exists = opts.exists ?? (() => true);
    this.cache = opts.cache ?? new ToolCache(join(paths.root, 'tools'));
    this.runnerDir = opts.runnerDir ?? join(REPO_ROOT, 'anchi/packages/cell-runner/dist');
    this.backends = {
      sbx: opts.backends?.sbx ?? new SbxBackend('sbx', (tool) => this.cache.path(tool)),
      instabox: opts.backends?.instabox ?? new InstaboxBackend(join(paths.state, 'run/ssh')),
    };
  }

  private configured(agent: string): BackendName {
    const { settings } = this.opts;
    return (Object.hasOwn(settings.agents, agent) && settings.agents[agent]) || settings.default;
  }

  /** The place chosen for the task, unless the user has turned it off since. */
  backendOf(task: string, agent: string): BackendName {
    const place = this.opts.place?.(task);
    return this.enabled().find((b) => placeOf(b) === place) ?? this.configured(agent);
  }

  /** The backends the settings name: no other is ever used, as a remote one costs money. */
  private enabled(): BackendName[] {
    const { settings } = this.opts;
    const named = new Set([settings.default, ...Object.values(settings.agents)]);
    return BACKENDS.filter((b) => named.has(b));
  }

  /** Whether each place can make sandboxes now, and which agents' tasks go there. */
  async status(): Promise<SandboxPlaceStatus[]> {
    const { settings } = this.opts;
    return Promise.all(
      this.enabled().map(async (backend) => {
        const problem = await this.backends[backend].check().then(
          () => undefined,
          (err: unknown) =>
            startHint(err instanceof GuestError ? err.code : '') ?? (err as Error).message,
        );
        return {
          place: placeOf(backend),
          backend,
          default: settings.default === backend,
          agents: Object.keys(settings.agents).filter((id) => settings.agents[id] === backend),
          ...(problem ? { problem } : {}),
        };
      }),
    );
  }

  places(): SandboxPlace[] {
    return this.enabled().map(placeOf);
  }

  /** Where an agent's or role's tasks run when nobody chose. */
  defaultPlace(agent: string): SandboxPlace {
    return placeOf(this.configured(agent));
  }

  // ── cells ────────────────────────────────────────────────

  /** `anchi-cell start` with its arguments; errors are printed as the guest prints them. */
  start(args: string[]): ChildProcessWithoutNullStreams {
    const child = new CellChild();
    const fail = (err: unknown) => {
      const { code, detail } =
        err instanceof GuestError
          ? err
          : { code: 'SANDBOX_START_FAILED', detail: (err as Error).message };
      child.stdout.write(`${JSON.stringify({ error: detail ? `${code}:${detail}` : code })}\n`);
      child.finish(1);
    };
    this.run(args, child).catch(fail);
    return child as unknown as ChildProcessWithoutNullStreams;
  }

  private parse(args: string[]): SandboxCell {
    const [task = '', agent = '', image, hash, connectors = '-', sandbox, runtime, ask = '-'] =
      args;
    const [egress = '-', , highRisk = '-', , access] = args.slice(8);
    const list = (v: string) => (v === '-' || !v ? [] : v.split(','));
    if (!NAME.test(task) || !NAME.test(agent)) throw new GuestError('BAD_TASK');
    if (hash !== 'base') throw new GuestError('SANDBOX_IMAGE_UNSUPPORTED', image);
    if (runtime !== 'claude-code' && runtime !== 'codex')
      throw new GuestError('SANDBOX_RUNTIME_UNSUPPORTED', runtime);
    if (sandbox !== 'cell') throw new GuestError('SANDBOX_MODE_UNSUPPORTED', sandbox);
    const known: readonly string[] = [...PROXY_CONNECTORS, ...HOST_SERVICE_CONNECTORS];
    const other = list(connectors).filter((c) => !known.includes(c));
    if (other.length) throw new GuestError('SANDBOX_CONNECTOR_UNSUPPORTED', other.join(','));
    return {
      task,
      agent,
      runtime,
      connectors: list(connectors),
      ask: list(ask),
      highRiskDisabled: list(highRisk),
      ...(egress === '-'
        ? {}
        : { egress: JSON.parse(Buffer.from(egress, 'base64url').toString()) as string[] }),
      ...(access
        ? {
            access: JSON.parse(
              Buffer.from(access, 'base64url').toString(),
            ) as SandboxCell['access'],
          }
        : {}),
    };
  }

  private async run(args: string[], child: CellChild): Promise<void> {
    const cell = this.parse(args);
    const { task, agent } = cell;
    // The previous sandbox of this task may still be saving its home.
    for (let previous; (previous = this.live.get(task));) {
      if (previous.running) void previous.running.stop().catch(() => {});
      await previous.closed;
    }
    const name = this.backendOf(task, agent);
    const backend = this.backends[name];
    const id = `${task.slice(0, 31).replace(/-+$/, '')}-${randomBytes(4).toString('hex')}`;
    let gone!: () => void;
    const live: Live = {
      id,
      agent,
      backend,
      cancel: () => void child.kill(),
      closed: new Promise((resolve) => (gone = resolve)),
    };
    // From here on the task's sandboxes, older ones too, are this call's: `sweep` and a second
    // start keep away until it ends.
    this.live.set(task, live);
    let removed = true;
    let begun = false;
    try {
      // One whose home could not be saved is newer than the saved home: try again, or do not start.
      // When it cannot be removed either, it stays the latest until the new sandbox takes over below.
      for (const [old, trace] of Object.entries(this.records())) {
        if (trace.task !== task || !trace.unsaved) continue;
        await this.finalSave(task, { id: old, backend: this.backends[trace.backend] });
        await this.retire(old, { ...trace, unsaved: false }).catch((err: Error) =>
          this.log(`sandbox ${old} not removed: ${err.message}`),
        );
      }
      // One saved before goes on being saved: the older copy would come back instead.
      live.keep = this.saved(task) || (this.opts.keeps?.(task) ?? true);
      const tools = sandboxTools(cell.runtime, backend.arch);
      if (backend.localTools) await this.cache.ensure(tools);
      if (child.cancelled) throw new GuestError('SANDBOX_CANCELLED');
      // Before the sandbox exists, so a crash at any point still finds it.
      this.remember(id, { task, backend: name, unsaved: false });
      const running = await startSandbox(
        id,
        cell,
        backend,
        this.opts.registrar,
        {
          tools,
          pack: () => this.pack(agent),
          restore: () => this.restore(task, live),
          // Until the runner was given work, the home is the saved one, or empty.
          save: () => (begun && live.keep ? this.finalSave(task, live) : Promise.resolve()),
        },
        (line) => {
          this.log(line);
          if (!line.startsWith('sandbox ')) return;
          removed = false;
          this.tellKept(task, id, name);
        },
        () => child.cancelled,
      );
      live.running = running;
      // The new sandbox has the task's work from here on, and any older one does not: one write.
      const records = Object.entries(this.records()).map(([other, trace]): [string, Trace] => [
        other,
        trace.task === task ? { ...trace, unsaved: other === id && live.keep === true } : trace,
      ]);
      try {
        this.writeRecords(Object.fromEntries(records));
      } catch (err) {
        await running.stop().catch((e: Error) => {
          removed = false;
          this.log(`sandbox ${id} not removed: ${e.message}`);
          this.tellKept(task, id, name);
        });
        throw err;
      }
      begun = true;
      child.stdin.pipe(running.child.stdin);
      running.child.stdin.on('error', () => {});
      running.child.stdout.pipe(child.stdout, { end: false });
      running.child.stderr.pipe(child.stderr, { end: false });
      child.onKill = () => running.child.kill('SIGTERM');
      if (child.killed) child.onKill();
      await running.ended;
      await running.stop().catch((err: Error) => {
        removed = false;
        this.log(`sandbox ${id} not removed: ${err.message}`);
        this.tellKept(task, id, name);
      });
      child.finish(running.child.exitCode ?? 0);
    } finally {
      // A sandbox that could not be removed stays on record for the next start of the daemon.
      try {
        if (removed) this.forget(id);
      } catch (err) {
        // Removing it again at the next start does no harm.
        this.log(`the record of sandbox ${id} was not removed: ${(err as Error).message}`);
      }
      if (this.live.get(task) === live) this.live.delete(task);
      gone();
      if (!removed) this.opts.changed?.();
    }
  }

  list(): { task: string; agent: string; active: boolean }[] {
    return [...this.live].map(([task, { agent }]) => ({ task, agent, active: true }));
  }

  async stop(task: string): Promise<void> {
    const live = this.live.get(task);
    if (!live) return;
    if (live.running) await live.running.stop();
    else live.cancel?.();
    await live.closed;
  }

  /**
   * Removes what a daemon that did not stop cleanly left, saving each home first. Only the
   * sandboxes it wrote down: others in the same account may belong to another computer. In the
   * background; a task that continues meanwhile waits for its own. Those of a live task are its
   * own to remove. Also run by a timer, for what could not be removed before.
   */
  reap(keep: string[] = []): string[] {
    const stale = Object.entries(this.records()).filter(
      ([, { task }]) => !this.live.has(task) && !keep.includes(task),
    );
    const byTask = new Map<string, [string, Trace][]>();
    for (const entry of stale) {
      const { task } = entry[1];
      byTask.set(task, [...(byTask.get(task) ?? []), entry]);
    }
    for (const [task, traces] of byTask) {
      const live: Live = {
        id: traces[0]![0],
        agent: '',
        backend: this.backends[traces[0]![1].backend],
        closed: Promise.resolve(),
      };
      live.closed = Promise.all(
        traces.map(([id, trace]) =>
          this.retire(id, trace).catch((err: Error) => {
            this.log(`sandbox ${id} not removed: ${err.message}`);
            this.tellKept(task, id, trace.backend);
          }),
        ),
      ).then(() => {
        if (this.live.get(task) === live) this.live.delete(task);
        this.opts.changed?.();
      });
      this.live.set(task, live);
    }
    return [...byTask.keys()];
  }

  /** Sandboxes of deleted tasks that are still there: no transcript is left to say so in. */
  left(): string[] {
    return Object.entries(this.records())
      .filter(([, { task }]) => !this.exists(task))
      .map(([id, { backend }]) => `${backend}: anchi-task-${id}`);
  }

  remote(task: string, agent: string): boolean {
    // One that is still there says it itself, whatever the settings say now.
    const box = Object.values(this.records()).find((r) => r.task === task);
    return placeOf(box?.backend ?? this.backendOf(task, agent)) === 'remote';
  }

  /** Tasks whose sandbox is still there although it should be gone. */
  kept(): string[] {
    const tasks = Object.values(this.records()).map(({ task }) => task);
    return [...new Set(tasks)].filter((task) => !this.live.has(task) && this.exists(task));
  }

  /** Says once per sandbox that it is still there. */
  private tellKept(task: string, id: string, backend: string, text?: string): void {
    if (this.told.has(id)) return;
    this.told.add(id);
    this.opts.notice?.(
      task,
      text ??
        `this task's ${backend} sandbox (anchi-task-${id}) could not be removed${backend === 'instabox' ? ' and is billed until it is' : ''}. Anchi tries again every ten minutes while it runs.`,
    );
  }

  private readonly told = new Set<string>();
  private readonly retiring = new Map<string, Promise<void>>();

  /** Removes a sandbox left behind, after saving its home if that was not done. */
  private retire(id: string, trace: Trace): Promise<void> {
    const mine =
      this.retiring.get(id) ??
      this.retireOnce(id, trace).finally(() => void this.retiring.delete(id));
    this.retiring.set(id, mine);
    return mine;
  }

  private async retireOnce(id: string, { task, backend: name, unsaved }: Trace): Promise<void> {
    const backend = this.backends[name];
    if (unsaved) await this.finalSave(task, { id, backend });
    await backend.destroy(id);
    this.forget(id);
  }

  private get recordFile(): string {
    return join(this.opts.paths.root, 'sandboxes.json');
  }

  private records(): Record<string, Trace> {
    try {
      const value = JSON.parse(readFileSync(this.recordFile, 'utf8')) as Record<string, Trace>;
      return Object.fromEntries(
        Object.entries(value).filter(
          ([id, r]) => NAME.test(id) && NAME.test(r.task) && BACKENDS.includes(r.backend),
        ),
      );
    } catch {
      return {};
    }
  }

  private writeRecords(records: Record<string, Trace>): void {
    writeFileSync(`${this.recordFile}.new`, JSON.stringify(records), { mode: 0o600 });
    renameSync(`${this.recordFile}.new`, this.recordFile);
  }

  private remember(id: string, trace: Trace): void {
    this.writeRecords({ ...this.records(), [id]: trace });
  }

  private forget(id: string): void {
    const records = this.records();
    delete records[id];
    this.writeRecords(records);
  }

  // ── homes ────────────────────────────────────────────────

  private home(task: string): string {
    if (!NAME.test(task)) throw new GuestError('BAD_TASK');
    return join(this.opts.paths.homes, `${task}.tgz`);
  }

  /** Its home was saved here, so a new sandbox of it has it back. */
  saved(task: string): boolean {
    return existsSync(this.home(task));
  }

  /** Its live sandbox goes with everything in it. */
  discards(task: string): boolean {
    return this.live.get(task)?.keep === false;
  }

  /** The home as the sandbox packs it. Kept as it is: this computer never unpacks it. */
  private save(task: string, live: Box): Promise<void> {
    live.saving ??= this.saveHome(task, live).finally(() => (live.saving = undefined));
    return live.saving;
  }

  /**
   * The save after which the sandbox is removed, so nothing older counts: neither an earlier
   * checkpoint nor one still running, since the sandbox may have written files after it. The
   * files of a deleted task are not wanted, also when it is deleted during the save.
   */
  private async finalSave(task: string, box: Box): Promise<void> {
    await box.saving?.catch(() => {});
    if (!this.exists(task)) return this.dropHome(task);
    try {
      await this.save(task, box);
      if (!this.exists(task)) this.dropHome(task);
    } catch (err) {
      if (!this.exists(task)) return this.dropHome(task);
      const reason = (err as Error).message;
      if (await box.backend.exists(box.id).catch(() => true)) {
        this.log(`the home of ${task} was not saved, sandbox ${box.id} is kept: ${reason}`);
        this.tellKept(
          task,
          box.id,
          box.backend.name,
          `this task's files could not be saved (${reason}), so its ${box.backend.name} sandbox is kept${box.backend.name === 'instabox' ? ' and billed' : ''}. Anchi tries again every ten minutes and when you continue the task; deleting the task discards them.`,
        );
        throw new GuestError('SANDBOX_HOME_NOT_SAVED', reason);
      }
      this.log(`the home of ${task} is lost, its sandbox ${box.id} is gone: ${reason}`);
    }
  }

  private async saveHome(task: string, live: Box): Promise<void> {
    const file = this.home(task);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const excludes = NOT_SAVED.map((path) => `--exclude='${path}'`).join(' ');
    const child = live.backend.spawn(
      live.id,
      ['sh', '-c', `cd /home/agent && exec tar --sparse -cz ${excludes} .`],
      'root',
    );
    child.stdin.end();
    child.stderr.resume();
    const ended = new Promise<number>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => resolve(code ?? -1));
    });
    ended.catch(() => {});
    let size = 0;
    const limit = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.length;
        done(size > HOME_MAX_BYTES ? new Error('larger than 1 GB') : null, chunk);
      },
    });
    const temporary = `${file}.${live.id}`;
    const packed = pipeline(
      child.stdout,
      limit,
      createWriteStream(temporary, { mode: 0o600 }),
    ).then(() => ended);
    try {
      // 1: a file changed while it was read.
      const limitMs = this.opts.saveTimeoutMs ?? HOME_SAVE_MS;
      const code = await within(limitMs, packed, () => limit.destroy());
      if (code !== 0 && code !== 1) throw new Error(`tar ended with ${code}`);
      renameSync(temporary, file);
    } catch (err) {
      abandon(child);
      rmSync(temporary, { force: true });
      throw err;
    }
  }

  private async restore(task: string, live: Live): Promise<void> {
    const file = this.home(task);
    if (!existsSync(file)) return;
    const child = live.backend.spawn(live.id, ['sh', '-c', 'exec tar -xz -C /home/agent'], 'agent');
    const r = await feed(child, createReadStream(file), STEP_MS).catch((err: Error) => {
      throw new GuestError('SANDBOX_HOME_NOT_RESTORED', err.message);
    });
    if (r.code !== 0) throw new GuestError('SANDBOX_HOME_NOT_RESTORED', task);
  }

  /** Saves the live cell's home, which the services then scan for real credentials. */
  async checkpoint(task: string): Promise<void> {
    const live = this.live.get(task);
    if (!live?.running) throw new GuestError('CELL_NOT_RUNNING');
    await this.save(task, live);
  }

  /** After the scan of a checkpoint: a home that is not kept was here only for that. */
  scanned(task: string): void {
    if (this.discards(task)) this.dropHome(task);
  }

  /**
   * Deletes the homes of tasks that no longer exist, and the sandboxes kept for them. Resolves
   * when those sandboxes are gone or could not be removed; `left` tells which.
   */
  async prune(): Promise<void> {
    this.pruneHomes();
    this.reap();
    await Promise.all(
      [...this.live].filter(([task]) => !this.exists(task)).map(([, live]) => live.closed),
    );
  }

  /** Never throws: a file that stays must not keep a sandbox, or end the daemon. */
  private dropHome(name: string, file = this.home(name)): void {
    try {
      rmSync(file, { force: true });
    } catch (err) {
      this.log(`the saved home ${name} was not deleted: ${(err as Error).message}`);
    }
  }

  private pruneHomes(): void {
    let names: string[] = [];
    try {
      names = readdirSync(this.opts.paths.homes);
    } catch {
      return;
    }
    for (const name of names) {
      const task = name.split('.')[0]!;
      if (!this.exists(task) && !this.live.has(task))
        this.dropHome(name, join(this.opts.paths.homes, name));
    }
  }

  // ── files every sandbox gets ─────────────────────────────

  private skillsDir(agent: string): string {
    if (!NAME.test(agent)) throw new GuestError('BAD_AGENT');
    return join(this.opts.paths.root, 'skills', agent);
  }

  setSkills(agent: string, files: unknown): { agent: string; files: number } {
    const target = this.skillsDir(agent);
    const entries = Object.entries((files ?? {}) as Record<string, unknown>);
    if (entries.length > 2000) throw new GuestError('BAD_SKILLS');
    let total = 0;
    const decoded = entries.map(([path, data]): [string, Buffer] => {
      if (!SKILL_PATH.test(path) || path.split('/').some((p) => !p || p === '..' || p === '.'))
        throw new GuestError('BAD_SKILL_PATH');
      const content = Buffer.from(String(data), 'base64');
      total += content.length;
      if (total > SKILLS_MAX) throw new GuestError('SKILLS_TOO_LARGE');
      return [path, content];
    });
    rmSync(target, { recursive: true, force: true });
    for (const [path, content] of decoded) {
      mkdirSync(dirname(join(target, path)), { recursive: true });
      writeFileSync(join(target, path), content, { mode: 0o644 });
    }
    return { agent, files: decoded.length };
  }

  purgeAgent(agent: string): { home: boolean; skills: boolean; policy: string[] } {
    const dir = this.skillsDir(agent);
    const skills = existsSync(dir);
    rmSync(dir, { recursive: true, force: true });
    return { home: false, skills, policy: [] };
  }

  private pack(agent: string): ChildProcessWithoutNullStreams {
    const stage = mkdtempSync(join(tmpdir(), 'anchi-stage-'));
    try {
      const anchi = join(stage, 'opt/anchi');
      const certs = join(stage, 'etc/ssl/certs');
      mkdirSync(anchi, { recursive: true });
      mkdirSync(certs, { recursive: true });
      for (const name of ['runner.mjs', 'mcp.mjs', 'relay.mjs']) {
        const source = join(this.runnerDir, name);
        if (!existsSync(source))
          throw new GuestError(
            'SANDBOX_RUNNER_NOT_BUILT',
            'pnpm --filter @anchi/cell-runner bundle',
          );
        copyFileSync(source, join(anchi, name));
      }
      const skills = this.skillsDir(agent);
      if (existsSync(skills)) cpSync(skills, join(stage, 'opt/anchi-skills'), { recursive: true });
      copyFileSync(this.opts.paths.caBundle, join(certs, 'ca-certificates.crt'));
      const child = spawn('tar', ['--no-xattrs', '-c', '-f', '-', '-C', stage, 'opt', 'etc'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, COPYFILE_DISABLE: '1' },
      });
      child.on('close', () => rmSync(stage, { recursive: true, force: true }));
      return child;
    } catch (err) {
      rmSync(stage, { recursive: true, force: true });
      throw err;
    }
  }

  // ── audit ────────────────────────────────────────────────

  /** The task's rows of the proxy's audit log, as `anchi-cell audit` answers. */
  audit(task: string): { rows: unknown[]; total: number; truncated: boolean } {
    if (!NAME.test(task)) throw new GuestError('BAD_TASK');
    const rows: unknown[] = [];
    for (const file of [`${this.opts.paths.audit}.1`, this.opts.paths.audit]) {
      let text: string;
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      for (const line of text.split('\n')) {
        if (!line.includes(task)) continue;
        try {
          const row = JSON.parse(line) as { task?: unknown };
          if (row.task === task) rows.push(row);
        } catch {
          // A line cut by the rotation.
        }
      }
    }
    return {
      rows: rows.slice(-AUDIT_MAX_ROWS),
      total: rows.length,
      truncated: rows.length > AUDIT_MAX_ROWS,
    };
  }
}

type Connector = (typeof PROXY_CONNECTORS | typeof HOST_SERVICE_CONNECTORS)[number];

/** Registers sandboxes with the services over their control socket. */
export function hostRegistrar(client: Pick<ControlClient, 'call'>): SandboxRegistrar {
  return {
    register: async (cell) => {
      const register = () =>
        client.call({
          op: 'sandbox.register',
          task: cell.task,
          agent: cell.agent,
          runtime: cell.runtime === 'codex' ? 'codex' : 'claude',
          connectors: cell.connectors as Connector[],
          ask: cell.ask as Connector[],
          high_risk_disabled: cell.highRiskDisabled ?? [],
          egress: cell.egress ?? null,
          ...(cell.access ? { access: cell.access.levels, comment_on: cell.access.commentOn } : {}),
        }) as ReturnType<SandboxRegistrar['register']>;
      try {
        return await register();
      } catch (err) {
        // Left by an unregister that failed: this daemon runs one sandbox per task at a time.
        if (!(err as Error).message.includes('SANDBOX_EXISTS')) throw err;
        await client.call({ op: 'sandbox.unregister', task: cell.task });
        return register();
      }
    },
    unregister: async (task) => void (await client.call({ op: 'sandbox.unregister', task })),
  };
}
