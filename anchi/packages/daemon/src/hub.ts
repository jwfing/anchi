import type { PeerTasks } from './peer-tasks.ts';
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  agentFile,
  BASE_IMAGE,
  runtimeImage,
  DEFAULT_MAX_TASKS,
  type HomeLayout,
  listAgentIds,
  loadImage,
  type ResolvedAgent,
  resolveAgent,
  type Runtime,
  runtimeSchema,
  accessExceeds,
  checkResult,
  limitAccess,
  listRoleIds,
  loadRole,
  type Role,
  roleAgent,
  SOCIAL_CONNECTORS,
} from '@anchi/core';
import type {
  AgentStatus,
  AgentSummary,
  RoleInfo,
  RuntimeEvent,
  TaskRow,
  TaskSandbox,
} from '@anchi/protocol';
import { CellSession } from './cell.ts';
import type { SkillStore } from './skills.ts';
import { type SpawnRequest, ToolDispatcher } from './tools.ts';
import type { Guest } from './guest.ts';
import { instructions, WORKDIR } from './prompt.ts';
import type { Store } from './store.ts';
import type { TeamCoordinator } from './team-coordinator.ts';
import type { TeamWorker } from './team.ts';
import type { SandboxPlace } from './sandbox-cells.ts';
import { handIn, type TaskStep } from './workflows.ts';

/** An agent as a task runs it: a workflow's step replaces what its file grants. */
type TaskAgent = ResolvedAgent & { step?: TaskStep };

export const IDLE_MS = 10 * 60_000;
/** Cells doing work at once, unless `maxCells` in settings.yaml says otherwise. */
export const DEFAULT_MAX_CELLS = 4;
/**
 * Cells alive at once, those waiting for a delegated task included; the guest refuses more
 * (anchi_cell.py MAX_CELLS). A waiting cell still holds its runtime's memory.
 */
export const CELL_CEILING = 16;

interface Job {
  taskId: string;
  text: string;
}

interface AgentState {
  id: string;
  agent?: ResolvedAgent;
  error?: string;
  /** Not an agent of the user's: task agents are made from it. */
  role: boolean;
  /** A task was made from the role, so clients list it. */
  used: boolean;
  queue: Job[];
  /** Turns running now, by task: up to the agent's `maxTasks`, one per task. */
  running: Map<string, { job: Job; controller: AbortController }>;
}

interface LiveCell {
  session: CellSession;
  agentId: string;
  /** Agent settings the cell was started with; a change means a new cell. */
  key: string;
  idle?: NodeJS.Timeout;
  lastUsed: number;
  /** The task went on without its files and conversation, and has no new session yet. */
  fresh?: boolean;
}

export const DEFAULT_TURN_TIMEOUT_MS = 60 * 60_000;

/** Calls `expired` once it has run for `ms`, not counting the time it is paused. */
class TurnClock {
  private left: number;
  private since = 0;
  private pauses = 0;
  private timer?: NodeJS.Timeout;

  constructor(
    ms: number,
    private readonly expired: () => void,
  ) {
    this.left = ms;
    this.start();
  }

  private start(): void {
    this.since = Date.now();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.expired();
    }, this.left);
  }

  /** Counted: it goes on when every pause was resumed. */
  pause(): void {
    if (this.pauses++ || !this.timer) return;
    clearTimeout(this.timer);
    // At least 1: a wait that begins just as the time is up must not switch the limit off.
    this.left = Math.max(1, this.left - (Date.now() - this.since));
  }

  resume(): void {
    if (--this.pauses === 0 && this.timer) this.start();
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
const SCAN_TIMEOUT_MS = 120_000;
/** How long closing waits for the cell to exit (the runner is killed after 15 s). */
const CLOSE_WAIT_MS = 20_000;
/** How long a task waits for a free cell before it fails. */
const ROOM_WAIT_MS = 10 * 60_000;
const SHUTDOWN_SCAN_MS = 30_000;

/**
 * Delegation limits. They stop runaway loops and cost; they are not a security control (the
 * `delegates` allowlist is).
 */
export const DELEGATION = { maxDepth: 3, maxChildren: 10, maxTreeTurns: 60 };

export interface HubOptions {
  peers?: () => PeerTasks;
  team?: () => TeamCoordinator;
  worker?: () => TeamWorker;
  layout: HomeLayout;
  store: Store;
  guest: Guest;
  /** What a task's sandbox leaves behind; undefined where every task keeps its home. */
  files?: () =>
    | {
        /** Its home was saved here: a new sandbox has it back. */
        saved(task: string): boolean;
        /** Its live sandbox goes with everything in it. */
        discards(task: string): boolean;
        /** Whether the task's sandbox is on a remote machine. */
        remote(task: string, agent: string): boolean;
        /** Where task agents can run. */
        places(): SandboxPlace[];
        defaultPlace(agent: string): SandboxPlace;
        /** Tasks whose sandbox is still there although it should be gone. */
        kept(): string[];
      }
    | undefined;
  submitResult?(taskId: string, result: unknown): { ok: true };
  idleMs?: number;
  /** How long a task waits for a free cell (default 10 minutes). */
  roomWaitMs?: number;
  /** Cells doing work at once (`maxCells` in settings.yaml); DEFAULT_MAX_CELLS otherwise. */
  maxCells?: () => number;
  /** Scan each cell for real credential values before closing it, and save its audit rows after (default true). */
  scanOnClose?: boolean;
  /** Skills copied into an agent's cells. */
  skills?: SkillStore;
  /** A connector service holds a cell's write for approval (see ApprovalWatcher.addPolicy). */
  onPolicyApproval?(task: TaskRow, connector: string, id: string): Promise<void>;
  /**
   * Longest a single turn may work before it is cancelled and the task fails; waiting for tasks it
   * delegated does not count.
   */
  turnTimeoutMs?: number;
  log?(msg: string): void;
  /**
   * Agents defined by Anchi itself (the builder); their ids are reserved. `agent()` gives the
   * agent as configured now; with a runtime, the same agent on that runtime, for a task whose
   * session started there.
   */
  builtins?: { id: string; agent: (runtime?: Runtime) => ResolvedAgent }[];
  /** Rewrites a turn's input before the runtime sees it (the builder's inventory). */
  turnInput?: (agent: ResolvedAgent, text: string) => string | Promise<string>;
}

export interface HubEvents {
  event: [{ taskId: string; agentId: string; seq?: number; event: RuntimeEvent }];
  task: [TaskRow];
  agents: [AgentSummary[]];
  /** A turn ended; `reply` is the final message (agent-originated). */
  turnEnded: [{ task: TaskRow; reply: string }];
  /** The credential scan taken before a cell closed found real credential values. */
  scanFinding: [{ taskId: string; agentId: string; labels: string[] }];
  /** The scan stopped at a limit before the end: what came after was not checked. */
  scanPartial: [{ taskId: string; agentId: string; files: number; reason: string }];
}

function cellKey(agent: TaskAgent, imageHash: string): string {
  return JSON.stringify([
    agent.runtime,
    agent.image,
    imageHash,
    agent.connectors,
    agent.sandbox,
    agent.egress ?? null,
    ...(agent.step ? [agent.step.access, agent.step.commentOn] : []),
  ]);
}

/**
 * Owns agents, tasks and cells: up to `maxTasks` turns of an agent at a time (one per task), a
 * FIFO queue behind them, a cell per task that stays alive between turns until the idle timeout.
 */
export class Hub extends EventEmitter<HubEvents> {
  private stopping = false;
  private states = new Map<string, AgentState>();
  private cells = new Map<string, LiveCell>();
  private waiters = new Map<string, ((t: TaskRow) => void)[]>();
  private builds = new Map<string, Promise<void>>();
  private log: (msg: string) => void;

  readonly tools: ToolDispatcher;

  constructor(private opts: HubOptions) {
    super();
    this.log = opts.log ?? (() => {});
    this.tools = new ToolDispatcher({
      agents: () => [...this.summaries(), ...(this.opts.peers?.()?.agents() ?? [])],
      delegate: (parent, agent, target, text, key) =>
        this.delegate(parent, agent, target, text, key),
      spawn: (parent, agent, request, key) => this.spawn(parent, agent, request, key),
      roles: (agent) => this.rolesOf(agent),
      output: (id) => {
        const step = this.opts.store.taskStep<TaskStep>(id);
        if (!step || !Object.keys(step.result).length) return undefined;
        return this.opts.store.taskResult(id) ?? null;
      },
      sendTask: (id, text, key) => {
        const step = this.opts.store.taskStep<TaskStep>(id);
        return this.sendTask(id, text + handIn(step?.result ?? {}), key);
      },
      getTask: (id) => this.getTask(id),
      children: (id) => this.children(id),
      wait: (id) => this.wait(id),
      blocked: (id) => this.block(id),
      policyApproval: async (task, connector, id) => {
        if (!this.opts.onPolicyApproval) throw new Error('approvals are not available');
        await this.opts.onPolicyApproval(task, connector, id);
      },
      submitResult: (id, result) => {
        const step = this.opts.store.taskStep<TaskStep>(id);
        if (step?.role) {
          const checked = checkResult(step.result, result);
          if ('error' in checked) throw new Error(checked.error);
          this.opts.store.setTaskResult(id, checked.values);
          return { ok: true };
        }
        if (!this.opts.submitResult) throw new Error('workflows are not available');
        return this.opts.submitResult(id, result);
      },
    });
    this.reload();
  }

  // ── agents ───────────────────────────────────────────────

  private builtin(id: string, runtime?: Runtime): ResolvedAgent | undefined {
    return this.opts.builtins?.find((a) => a.id === id)?.agent(runtime);
  }

  private resolve(id: string): ResolvedAgent {
    return (
      this.builtin(id) ??
      (this.isRole(id)
        ? roleAgent(loadRole(id, this.opts.layout))
        : resolveAgent(id, this.opts.layout))
    );
  }

  /** An agent of the same id hides a role. */
  isRole(id: string): boolean {
    return (
      !this.opts.builtins?.some((a) => a.id === id) &&
      !listAgentIds(this.opts.layout).includes(id) &&
      listRoleIds(this.opts.layout).includes(id)
    );
  }

  /**
   * The agent a task runs as. A task keeps the runtime its session started on: another runtime
   * cannot resume that session. A built-in agent resolves on that runtime even when its
   * configured one changed; a file-defined agent resolves as its file says now, and
   * `runtimeMismatch` refuses the turn when that runtime no longer matches the task's.
   */
  private agentFor(task: TaskRow): TaskAgent {
    const pinned = runtimeSchema.safeParse(task.runtime);
    let step = this.opts.store.taskStep<TaskStep>(task.id);
    let agent: ResolvedAgent;
    if (this.isRole(task.agentId)) {
      const role = loadRole(task.agentId, this.opts.layout);
      agent = roleAgent(
        role,
        step?.role?.runtime ?? pinned.data,
        step?.role?.repository ?? step?.commentOn?.split('#')[0],
      );
      // The role as its file says now is the limit, also for a task made before a change.
      if (step) step = { ...step, access: limitAccess(role, step.access) };
      if (step && !step.commentOn && step.access.github === 'comment')
        step.access = { ...step.access, github: 'read' };
    } else {
      agent =
        (pinned.success && this.builtin(task.agentId, pinned.data)) || this.resolve(task.agentId);
    }
    if (!step) return agent;
    const access = Object.entries(step.access);
    return {
      ...agent,
      step,
      connectors: access.map(([c]) => c) as ResolvedAgent['connectors'],
      approvals: Object.fromEntries(access.filter(([, level]) => level === 'ask')),
      // What the agent's file allows beyond its connectors was not given by the step.
      highRisk: { ...agent.highRisk, disable: [] },
      delegates: [],
      roles: [],
    };
  }

  /**
   * Why the agent cannot continue the task, or nothing. Its session belongs to the runtime it
   * started on; an agent file that now names another one (whose model, sandbox and effort the
   * old runtime may not accept) cannot take the thread over.
   */
  private runtimeMismatch(task: TaskRow, agent: ResolvedAgent): string | undefined {
    if (!task.resumeId || !task.runtime || task.runtime === agent.runtime) return undefined;
    return (
      `this task's session belongs to ${task.runtime}, but @${task.agentId} now runs on ` +
      `${agent.runtime}, which cannot resume it; start a new task, or run a failed one again ` +
      'with `anchi retry --fresh`'
    );
  }

  reload(): AgentSummary[] {
    const builtinIds = (this.opts.builtins ?? []).map((a) => a.id);
    const ids = [
      ...new Set([
        ...builtinIds,
        ...listAgentIds(this.opts.layout),
        ...listRoleIds(this.opts.layout),
      ]),
    ];
    for (const [id, s] of this.states) {
      if (!ids.includes(id) && !s.running.size && !s.queue.length) this.states.delete(id);
    }
    for (const id of ids) {
      const state: AgentState = this.states.get(id) ?? {
        id,
        role: false,
        used: false,
        queue: [],
        running: new Map(),
      };
      const role = this.isRole(id);
      if (role && !state.role) state.used = this.opts.store.listTasks(id, 1).length > 0;
      state.role = role;
      try {
        state.agent = this.resolve(id);
        state.error = undefined;
      } catch (err) {
        state.agent = undefined;
        state.error = (err as Error).message;
      }
      this.states.set(id, state);
      // A higher maxTasks lets queued tasks start now.
      void this.pump(state);
    }
    return this.emitAgents();
  }

  /** Agents that loaded without errors, as configured (triggers, connectors…). */
  resolvedAgents(): ResolvedAgent[] {
    return [...this.states.values()].flatMap((s) => (s.agent ? [s.agent] : []));
  }

  summaries(): AgentSummary[] {
    const files = this.opts.files?.();
    const kept = new Map<string, string[]>();
    for (const id of files?.kept() ?? []) {
      const agentId = this.opts.store.getTask(id)?.agentId;
      if (agentId) kept.set(agentId, [...(kept.get(agentId) ?? []), id]);
    }
    return [...this.states.values()]
      .filter((s) => !s.role || s.used)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((s) => {
        const status: AgentStatus = s.running.size ? 'working' : s.error ? 'error' : 'idle';
        const live = [
          ...s.running.keys(),
          ...s.queue.map((j) => j.taskId),
          ...(kept.get(s.id) ?? []),
        ];
        const remote = files ? [...new Set(live)].filter((id) => files.remote(id, s.id)) : [];
        return {
          id: s.id,
          ...(s.role ? { role: true } : {}),
          ...(remote.length ? { remoteTasks: remote } : {}),
          ...(kept.has(s.id) ? { kept: kept.get(s.id)! } : {}),
          ...(s.agent?.execution ? { execution: s.agent.execution } : {}),
          name: s.agent?.name ?? s.id,
          description: s.agent?.description,
          runtime: s.agent?.runtime,
          model: s.agent?.model,
          image: s.agent?.image,
          connectors: s.agent?.connectors ?? [],
          sandbox: s.agent?.sandbox,
          status,
          running: s.running.size,
          queued: s.queue.length,
          maxTasks: this.maxTasks(s),
          triggers: s.agent?.triggers.length ?? 0,
          delegates: s.agent?.delegates ?? [],
          skills: s.agent?.skills ?? [],
          error: s.error,
          file: s.agent?.sourceFiles.at(-1) ?? agentFile(this.opts.layout, s.id),
        };
      });
  }

  emitAgents(): AgentSummary[] {
    const list = this.summaries();
    this.emit('agents', list);
    return list;
  }

  /** Agents being deleted: no task or turn starts for them meanwhile. */
  private deleting = new Set<string>();

  beginDeleting(agentId: string): void {
    this.deleting.add(agentId);
  }

  endDeleting(agentId: string): void {
    this.deleting.delete(agentId);
  }

  private state(agentId: string): AgentState {
    if (this.deleting.has(agentId)) throw new Error(`@${agentId} is being deleted`);
    // A file created just now may not have reached the watcher yet.
    if (!this.states.has(agentId)) this.reload();
    const s = this.states.get(agentId);
    if (!s) throw new Error(`unknown agent "${agentId}"`);
    return s;
  }

  cellCount(): number {
    return this.cells.size;
  }

  liveTasks(): string[] {
    return [...this.cells.keys()];
  }

  // ── tasks ────────────────────────────────────────────────

  createTask(agentId: string, text: string, trigger = 'user', step?: TaskStep): TaskRow {
    if (agentId.includes('/')) return this.opts.peers!().create(agentId, text);
    const state = this.state(agentId);
    if (!state.agent) throw new Error(`agent "${agentId}" has a config error: ${state.error}`);
    if (!text.trim()) throw new Error('empty task');
    if (step && state.agent.execution)
      throw new Error(`@${agentId} runs on another node, which cannot hold it to a step's access`);
    if (state.role) {
      if (!step)
        throw new Error(
          `${agentId} is a role: an agent with \`roles: [${agentId}]\` makes task agents from it`,
        );
      const more = accessExceeds(loadRole(agentId, this.opts.layout), step.access);
      if (more) throw new Error(more);
    }
    state.used = true;
    let task = this.opts.store.createTask({ agentId, trigger, title: text });
    if (step) this.opts.store.setTaskStep(task.id, step);
    if (state.agent.execution) {
      this.opts.store.setExecution(task.id, state.agent.execution);
      task = this.getTask(task.id);
    }
    task = this.opts.peers?.()?.root(task) ?? task;
    this.emit('task', task);
    this.enqueue(state, { taskId: task.id, text });
    return task;
  }

  sendTask(taskId: string, text: string, requestKey?: string): TaskRow {
    if (!text.trim()) throw new Error('empty task');
    if (requestKey)
      return this.opts.store.teamEffect(requestKey, ['send', taskId, text], () =>
        this.sendTask(taskId, text),
      );
    const task = this.getTask(taskId);
    if (task.peer?.kind === 'mirror') return this.opts.peers!().send(task, text);
    const state = this.state(task.agentId);
    if (!state.agent) throw new Error(`agent "${task.agentId}" has a config error: ${state.error}`);
    if (!task.execution && state.agent.execution)
      throw new Error(
        'This task ran locally; start a new task to use the member’s new execution node.',
      );
    const mismatch = task.execution ? undefined : this.runtimeMismatch(task, this.agentFor(task));
    if (mismatch) throw new Error(mismatch);
    if (state.running.has(taskId) || state.queue.some((j) => j.taskId === taskId)) {
      throw new Error('this task already has a turn in progress');
    }
    // What it handed in answered the message before.
    const step = this.opts.store.taskStep<TaskStep>(taskId);
    if (step?.role) this.opts.store.setTaskStep(taskId, step);
    const row = this.opts.store.setStatus(taskId, 'queued');
    this.emit('task', row);
    this.enqueue(state, { taskId, text });
    return row;
  }

  getTask(taskId: string): TaskRow {
    const task = this.opts.store.getTask(taskId);
    if (!task) throw new Error(`unknown task "${taskId}"`);
    return task;
  }

  /**
   * Starts a task for `targetId` on behalf of a running task. The parent agent must list the
   * target in `delegates`, and the target must not already work on an ancestor of this task:
   * that agent would wait for itself.
   */
  delegate(
    parent: TaskRow,
    parentAgent: ResolvedAgent,
    targetId: string,
    text: string,
    requestKey?: string,
  ): TaskRow {
    if (!parentAgent.delegates.includes(targetId)) {
      throw new Error(`@${parentAgent.id} may not delegate to @${targetId}; see list_agents`);
    }
    if (requestKey)
      return this.opts.store.teamEffect(requestKey, ['delegate', parent.id, targetId, text], () =>
        this.delegate(parent, parentAgent, targetId, text),
      );
    this.checkDelegation(parent);
    for (
      let t: TaskRow | undefined = parent;
      t;
      t = t.parentId ? this.opts.store.getTask(t.parentId) : undefined
    ) {
      if (t.agentId === targetId) {
        throw new Error(`@${targetId} is already working on a task above this one`);
      }
    }
    if (targetId.includes('/')) return this.opts.peers!().delegate(parent, targetId, text);
    const state = this.state(targetId);
    if (!state.agent) throw new Error(`agent "${targetId}" has a config error: ${state.error}`);
    if (state.role) throw new Error(`${targetId} is a role; use anchi_spawn`);
    if (!text.trim()) throw new Error('empty task');
    return this.startChild(parent, state, text, (id) => `delegated to @${targetId} as ${id}`);
  }

  private checkDelegation(parent: TaskRow): void {
    if (parent.depth + 1 > DELEGATION.maxDepth) {
      throw new Error(`delegation is limited to ${DELEGATION.maxDepth} levels`);
    }
    if (this.opts.store.children(parent.id).length >= DELEGATION.maxChildren) {
      throw new Error(`a task may start at most ${DELEGATION.maxChildren} delegated tasks`);
    }
    if (this.opts.store.treeTurns(parent.rootId) >= DELEGATION.maxTreeTurns) {
      throw new Error(`this task tree used its ${DELEGATION.maxTreeTurns} turns`);
    }
  }

  /** The roles an agent may make task agents from, for the agent and for the user. */
  private rolesOf(agent: ResolvedAgent): Record<string, unknown>[] {
    const files = this.opts.files?.();
    return this.roles()
      .filter((r) => agent.roles.includes(r.id))
      .map(({ file: _file, ...r }) => ({
        ...r,
        ...(files ? { place: files.defaultPlace(r.id), places: files.places() } : {}),
      }));
  }

  roles(): RoleInfo[] {
    return listRoleIds(this.opts.layout).map((id) => {
      try {
        const role = loadRole(id, this.opts.layout);
        return {
          id,
          description: role.description,
          runtimes: role.runtimes,
          access: role.access as Record<string, string>,
          repositories: role.rules.flatMap((r) => r.repos),
          ...(role.differentRuntimeFrom ? { differentRuntimeFrom: role.differentRuntimeFrom } : {}),
          ...(role.file ? { file: role.file } : {}),
          ...(this.isRole(id) ? {} : { error: `an agent is named ${id} too; rename one of them` }),
        };
      } catch (err) {
        return {
          id,
          description: '',
          runtimes: [],
          access: {},
          repositories: [],
          error: (err as Error).message.slice(0, 2000),
        };
      }
    });
  }

  /**
   * Makes a task agent from a role for `parent`, its conductor. The conductor reads what others
   * wrote and may be misled, so nothing it asks for goes beyond the role's file.
   */
  spawn(
    parent: TaskRow,
    conductor: ResolvedAgent,
    request: SpawnRequest,
    requestKey?: string,
  ): TaskRow {
    if (!conductor.roles.includes(request.role))
      throw new Error(
        `@${conductor.id} may not use the role ${request.role}; see anchi_list_roles`,
      );
    if (requestKey)
      return this.opts.store.teamEffect(
        requestKey,
        ['spawn', parent.id, request.role, JSON.stringify(request)],
        () => this.spawn(parent, conductor, request),
      );
    this.checkDelegation(parent);
    if (!this.isRole(request.role)) throw new Error(`there is no role ${request.role}`);
    const role = loadRole(request.role, this.opts.layout);
    const pullRequest = request.pull_request ?? null;
    const repository = request.repository ?? pullRequest?.split('#')[0] ?? null;
    if (pullRequest && repository!.toLowerCase() !== pullRequest.split('#')[0]!.toLowerCase())
      throw new Error('the pull request is not in the repository');
    if (role.rules.length && !repository)
      throw new Error(`role ${role.id} has rules per repository: name the repository`);
    const access = request.access ?? role.access;
    const more = accessExceeds(role, access);
    if (more) throw new Error(more);
    if (access.github === 'comment' && !pullRequest)
      throw new Error(
        'commenting needs pull_request; without one, ask for the access {"github":"read"}',
      );
    const place = this.placeFor(role.id, request.place);
    const step: TaskStep = {
      role: {
        runtime: this.runtimeFor(role, parent, pullRequest, request.runtime),
        repository,
        ...(request.keep_files ? { keepFiles: true } : {}),
        ...(place ? { place } : {}),
      },
      access,
      commentOn: access.github === 'comment' ? pullRequest : null,
      result: request.result ?? {},
    };
    // Its file may have been written or repaired just now.
    if (!this.states.get(role.id)?.agent) this.reload();
    const text = [
      ...(repository ? [`Repository: https://github.com/${repository}`] : []),
      ...(pullRequest ? [`Pull request: ${pullRequest}`] : []),
      ...(repository ? [''] : []),
      request.task,
    ].join('\n');
    return this.startChild(
      parent,
      this.state(role.id),
      text + handIn(step.result),
      (id) =>
        `made ${id} from the role ${role.id}, on ${step.role!.runtime}` +
        (place ? `, ${place === 'remote' ? 'on a remote machine' : 'on this computer'}` : ''),
      step,
    );
  }

  /** Where a new task agent runs: written down, so that it stays there when the settings change. */
  private placeFor(role: string, asked?: SandboxPlace): SandboxPlace | undefined {
    const files = this.opts.files?.();
    if (!files) {
      if (asked) throw new Error('this daemon runs its tasks in one place only; leave out place');
      return undefined;
    }
    const places = files.places();
    if (asked && !places.includes(asked))
      throw new Error(
        `task agents run only ${places.join(' or ')} here; the user can turn on another place ` +
          'with `sandboxes` in settings.yaml',
      );
    return asked ?? files.defaultPlace(role);
  }

  /** The place written down for a task. */
  placeOf(taskId: string): SandboxPlace | undefined {
    return this.opts.store.taskStep<TaskStep>(taskId)?.role?.place;
  }

  /** The runtime of a new task agent: allowed by its role, and another one where that asks so. */
  private runtimeFor(
    role: Role,
    parent: TaskRow,
    pullRequest: string | null,
    asked?: Runtime,
  ): Runtime {
    if (asked && !role.runtimes.includes(asked))
      throw new Error(`role ${role.id} runs on ${role.runtimes.join(' or ')}, not ${asked}`);
    let others = role.differentRuntimeFrom
      ? this.opts.store.children(parent.id).filter((t) => t.agentId === role.differentRuntimeFrom)
      : [];
    // Only who worked on this pull request, when a task says which one it made.
    const url = pullRequest && `https://github.com/${pullRequest.replace('#', '/pull/')}`;
    const made = others.filter((t) =>
      t.links.some((l) => url && l.toLowerCase().startsWith(url.toLowerCase())),
    );
    if (made.length) others = made;
    const used = new Set(
      others.map((t) => this.opts.store.taskStep<TaskStep>(t.id)?.role?.runtime ?? t.runtime),
    );
    const free = role.runtimes.filter((r) => !used.has(r));
    const runtime = asked ?? free[0];
    if (!runtime || !free.includes(runtime))
      throw new Error(
        `role ${role.id} must run on another runtime than ${role.differentRuntimeFrom}, which used ` +
          `${[...used].join(' and ')}${free.length ? `; use ${free.join(' or ')}` : ''}`,
      );
    return runtime;
  }

  private startChild(
    parent: TaskRow,
    state: AgentState,
    text: string,
    note: (id: string) => string,
    step?: TaskStep,
  ): TaskRow {
    if (!state.agent) throw new Error(`"${state.id}" has a config error: ${state.error}`);
    state.used = true;
    return this.opts.store.transaction(() => {
      let task = this.opts.store.createTask({
        agentId: state.id,
        trigger: 'delegation',
        title: text,
        parent,
      });
      if (step) this.opts.store.setTaskStep(task.id, step);
      if (state.agent?.execution) {
        this.opts.store.setExecution(task.id, state.agent.execution);
        task = this.getTask(task.id);
      }
      task = this.opts.peers?.()?.localChild(parent, task) ?? task;
      this.emit('task', task);
      this.record(parent, { type: 'notice', text: `↳ ${note(task.id)}` });
      this.enqueue(state, { taskId: task.id, text });
      return task;
    });
  }

  /**
   * How a task came to exist, root first: `you`, `schedule`, `poll`, then each delegation,
   * e.g. `poll → @lead (t-1) → @developer (t-2)`.
   */
  origin(taskId: string): string {
    return this.originChain(taskId).join(' → ');
  }

  originChain(taskId: string): string[] {
    const chain: TaskRow[] = [];
    for (let t = this.opts.store.getTask(taskId); t && chain.length < 10;) {
      chain.unshift(t);
      t = t.parentId ? this.opts.store.getTask(t.parentId) : undefined;
    }
    if (!chain.length) return [];
    const root = chain[0]!.trigger === 'user' ? 'you' : chain[0]!.trigger;
    const peer = chain[0]!.peer;
    const imported =
      peer?.kind === 'execution' && peer.parent
        ? peer.lineage.slice(0, -1).map((ref) => `@${ref}`)
        : (chain[0]!.teamOrigin?.chain ?? [root]);
    return [...imported, ...chain.map((t) => `@${t.agentId} (${t.id})`)];
  }

  /** A line from Anchi in a task's transcript (approvals, delegation). */
  notice(taskId: string, text: string): void {
    const task = this.opts.store.getTask(taskId);
    if (task) this.record(task, { type: 'notice', text: text.slice(0, 2000) });
  }

  /**
   * Deletes a task with the tasks it delegated (and theirs), once none of them is running.
   * The task's cell, if still idle, goes too.
   */
  async deleteTask(taskId: string): Promise<number> {
    const task = this.getTask(taskId);
    const ids: string[] = [];
    const walk = (t: TaskRow) => {
      if (t.status === 'running' || t.status === 'queued') {
        throw new Error(`${t.id} is still ${t.status}; cancel it first`);
      }
      ids.push(t.id);
      for (const child of this.opts.store.children(t.id)) walk(child);
    };
    walk(task);
    await Promise.all(ids.map((id) => this.closeCell(id, 'task deleted')));
    return this.opts.store.deleteTasks(ids);
  }

  /** Deletes finished tasks older than `days`; their cells are long gone. */
  purge(days: number, now = Date.now()): number {
    return this.opts.store.deleteTasks(this.opts.store.finishedBefore(now - days * 86_400_000));
  }

  children(taskId: string): TaskRow[] {
    return this.opts.store.children(taskId);
  }

  cancelTask(taskId: string): void {
    const task = this.getTask(taskId);
    if (task.peer?.kind === 'mirror') {
      if (task.peer.observed) throw new Error('PEER_TASK_READ_ONLY');
      this.opts.peers!().cancel(task);
      return;
    }
    // Delegated work goes with the task that asked for it.
    for (const child of this.opts.store.children(taskId)) {
      if (child.peer?.kind === 'mirror' && child.peer.observed) continue;
      if (child.status === 'running' || child.status === 'queued') this.cancelTask(child.id);
    }
    // A task already finished keeps its result: cancelling it again is a no-op.
    if (task.status !== 'queued' && task.status !== 'running') return;
    if (task.execution) this.opts.team?.().cancel(task.id);
    const state = this.states.get(task.agentId);
    if (state) {
      state.queue = state.queue.filter((j) => j.taskId !== taskId);
      state.running.get(taskId)?.controller.abort();
    }
    this.closeCell(taskId, 'task cancelled');
    // A running turn finishes through its abort; anything else finishes here, exactly once.
    if (!state?.running.has(taskId)) this.finish(taskId, 'cancelled', 'cancelled');
  }

  /**
   * Every task of an agent with the tasks they delegated, whoever ran them: what deleting the
   * agent deletes.
   */
  agentTaskTree(agentId: string): TaskRow[] {
    const out = new Map<string, TaskRow>();
    const walk = (t: TaskRow) => {
      if (out.has(t.id)) return;
      out.set(t.id, t);
      for (const child of this.opts.store.children(t.id)) walk(child);
    };
    for (const id of this.opts.store.taskIdsOfAgent(agentId)) walk(this.getTask(id));
    return [...out.values()];
  }

  /**
   * Deletes an agent's task tree (see `agentTaskTree`), cancelling running and queued tasks
   * first and closing their cells. A surviving task that had delegated one of them gets a
   * notice. Returns how many tasks went.
   */
  async deleteAgentTasks(agentId: string): Promise<number> {
    const tasks = this.agentTaskTree(agentId);
    const ids = new Set(tasks.map((t) => t.id));
    const busy = tasks.filter((t) => t.status === 'running' || t.status === 'queued');
    for (const t of busy)
      if (!(t.peer?.kind === 'mirror' && t.peer.observed)) this.cancelTask(t.id);
    const settle = (id: string) =>
      Promise.race([this.wait(id), new Promise((r) => setTimeout(r, 60_000).unref())]);
    await Promise.all(
      busy.filter((t) => !(t.peer?.kind === 'mirror' && t.peer.observed)).map((t) => settle(t.id)),
    );
    if (
      busy.some(
        (t) =>
          t.peer?.kind === 'mirror' && ['queued', 'running'].includes(this.getTask(t.id).status),
      )
    )
      throw new Error(
        'Peer cancellation is still pending. Task records are retained; retry cleanup after the executor reconnects.',
      );
    await Promise.all([...ids].map((id) => this.closeCell(id, `@${agentId} deleted`)));
    for (const t of tasks) {
      if (t.parentId && !ids.has(t.parentId)) {
        this.notice(
          t.parentId,
          `delegated task ${t.id} (@${t.agentId}) was deleted with @${agentId}`,
        );
      }
    }
    return this.opts.store.deleteTasks([...ids]);
  }

  /**
   * Runs a failed or cancelled task again. By default its session continues with a note of why
   * the last turn ended, keeping the work it had done; `fresh` starts a new task with the
   * original request instead, and notes it in the old one.
   */
  retryTask(taskId: string, fresh = false): TaskRow {
    const task = this.getTask(taskId);
    if (task.peer?.kind === 'mirror' && task.peer.observed) throw new Error('PEER_TASK_READ_ONLY');
    if (task.status !== 'failed' && task.status !== 'cancelled') {
      throw new Error(`${task.id} is ${task.status}; only failed or cancelled tasks are run again`);
    }
    const events = this.opts.store.events(taskId);
    if (fresh) {
      const step = this.opts.store.taskStep<TaskStep>(taskId);
      if (step?.role)
        throw new Error(`${taskId} was made by a conductor; ask it to make another task agent`);
      if (step)
        throw new Error(
          `${taskId} is a workflow's step; resume its run with anchi workflow resume`,
        );
      const first = events.find((e) => e.event.type === 'input')?.event as
        { text?: string } | undefined;
      // The user asked for it, whatever started the original: a delegated task's fresh copy has
      // no parent waiting for it, so its origin must not claim one.
      const retry = this.createTask(task.agentId, first?.text || task.title);
      this.notice(taskId, `↻ started again as ${retry.id}`);
      this.notice(
        retry.id,
        `↻ a fresh start of ${taskId}${task.parentId ? ` (which @${this.opts.store.getTask(task.parentId)?.agentId ?? '?'} had delegated as ${task.parentId})` : ''}`,
      );
      return retry;
    }
    const error = [...events].reverse().find((e) => e.event.type === 'error')?.event as
      { message?: string } | undefined;
    const why =
      task.status === 'cancelled'
        ? 'it was cancelled'
        : (error?.message ?? 'it failed').slice(0, 300);
    return this.sendTask(
      taskId,
      `Your previous turn ended before it finished (${why}). Continue where you stopped: check the ` +
        'state of your work first, since some of it may already be done.',
    );
  }

  /** Resolves when the task's current turn ends. */
  wait(taskId: string): Promise<TaskRow> {
    const task = this.getTask(taskId);
    if (task.status !== 'queued' && task.status !== 'running') return Promise.resolve(task);
    return new Promise((resolve) => {
      const list = this.waiters.get(taskId) ?? [];
      list.push(resolve);
      this.waiters.set(taskId, list);
    });
  }

  private enqueue(state: AgentState, job: Job) {
    state.queue.push(job);
    this.emitAgents();
    // Dispatch only after the SQLite transaction creating the task and its receipt commits.
    queueMicrotask(() => this.pump(state));
  }

  private maxTasks(state: AgentState): number {
    return state.agent?.maxTasks ?? DEFAULT_MAX_TASKS;
  }

  /** Starts queued turns while the agent has free slots. */
  private pump(state: AgentState): void {
    if (this.stopping) return;
    while (state.running.size < this.maxTasks(state) && state.queue.length) {
      const job = state.queue.shift()!;
      if (this.opts.store.getTask(job.taskId)?.status === 'queued') void this.run(state, job);
    }
  }

  private async run(state: AgentState, job: Job): Promise<void> {
    const controller = new AbortController();
    state.running.set(job.taskId, { job, controller });
    this.emitAgents();
    try {
      await this.execute(state, job, controller.signal);
    } catch (err) {
      this.log(`task ${job.taskId}: ${(err as Error).message}`);
    }
    state.running.delete(job.taskId);
    this.emitAgents();
    this.pump(state);
  }

  record(task: TaskRow, event: RuntimeEvent): void {
    if (event.type === 'usage') {
      const agent = this.states.get(task.agentId)?.agent;
      const runtime =
        task.execution || agent?.execution
          ? (this.getTask(task.id).runtime ?? 'unknown')
          : (agent?.runtime ?? 'unknown');
      this.opts.store.recordUsage(
        {
          taskId: task.id,
          agentId: task.agentId,
          runtime,
          model: event.model ?? agent?.model ?? `${runtime} default`,
        },
        {
          input: event.inputTokens ?? 0,
          cachedInput: event.cachedInputTokens ?? 0,
          cacheWrite: event.cacheWriteTokens ?? 0,
          output: event.outputTokens ?? 0,
          reasoning: event.reasoningTokens ?? 0,
          costUsd: event.costUsd ?? 0,
        },
        event.cumulative === true,
      );
    }
    const seq =
      event.type === 'text.delta' ? undefined : this.opts.store.appendEvent(task.id, event);
    this.emit('event', { taskId: task.id, agentId: task.agentId, seq, event });
  }

  finish(taskId: string, status: 'done' | 'failed' | 'cancelled', result?: string) {
    if (result !== undefined) this.opts.store.setResult(taskId, result);
    const row = this.opts.store.setStatus(taskId, status);
    this.emit('task', row);
    if (status === 'done') this.emit('turnEnded', { task: row, reply: result ?? '' });
    if (row.parentId) {
      const parent = this.opts.store.getTask(row.parentId);
      const outcome = row.links[0] ?? (row.result ?? '').replace(/\s+/g, ' ').slice(0, 120);
      if (parent)
        this.record(parent, {
          type: 'notice',
          text: `↳ ${row.id} (@${row.agentId}) ${status}: ${outcome}`,
        });
    }
    for (const resolve of this.waiters.get(taskId) ?? []) resolve(row);
    this.waiters.delete(taskId);
  }

  private async execute(state: AgentState, job: Job, signal: AbortSignal): Promise<void> {
    let task = this.getTask(job.taskId);
    const agent = this.agentFor(task);
    if (!agent.step) state.agent = agent;
    if (task.execution) {
      const team = this.opts.team?.();
      if (!team) return this.finish(task.id, 'failed', 'remote execution is not configured');
      try {
        if (!team.active(task.id)) {
          if (task.depth > 0 && this.opts.store.treeTurns(task.rootId) >= DELEGATION.maxTreeTurns)
            throw new Error('delegation tree turn limit reached');
          this.opts.store.countTurn(task.id);
          this.record(task, {
            type: 'input',
            text: job.text.slice(0, 64_000),
            source: task.trigger === 'user' ? 'user' : 'task',
          });
        }
        task = this.opts.store.setStatus(task.id, 'running');
        this.emit('task', task);
        const outcome = await team.run(task, agent, job.text, signal);
        if (outcome.kind === 'finished') this.finish(task.id, outcome.status, outcome.result);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'remote execution failed';
        this.record(task, { type: 'error', message: message.slice(0, 2000), fatal: true });
        this.finish(task.id, 'failed', message);
      }
      return;
    }
    if (agent.execution)
      return this.finish(
        task.id,
        'failed',
        'The member moved to a remote node; start a new task there.',
      );
    // The agent moved to another runtime while this turn sat in the queue (sendTask refuses
    // earlier): the old resumeId must not reach the new runtime.
    const mismatch = this.runtimeMismatch(task, agent);
    if (mismatch) {
      this.record(task, { type: 'error', message: mismatch, fatal: true });
      return this.finish(task.id, 'failed', mismatch);
    }
    // Set on the first turn; a task that never got a session may still move with its agent.
    if (task.runtime !== agent.runtime) {
      this.opts.store.setRuntime(task.id, agent.runtime);
      task = { ...task, runtime: agent.runtime };
    }
    if (task.depth > 0 && this.opts.store.treeTurns(task.rootId) >= DELEGATION.maxTreeTurns) {
      return this.finish(
        task.id,
        'failed',
        `this task tree used its ${DELEGATION.maxTreeTurns} turns`,
      );
    }
    try {
      this.opts.peers?.()?.consume(task);
    } catch (error) {
      return this.finish(task.id, 'failed', (error as Error).message);
    }
    this.opts.store.countTurn(task.id);
    task = this.opts.store.setStatus(task.id, 'running');
    this.emit('task', task);
    this.record(task, {
      type: 'input',
      text: job.text.slice(0, 64_000),
      source: task.trigger === 'user' ? 'user' : 'task',
    });

    let reply = '';
    let failure: string | undefined;
    let timedOut = false;
    // In line for a cell from now, before the image checks: a cell that frees up meanwhile goes
    // to whoever is first in line, not to a task that happens to check sooner.
    const queued = !this.cells.has(task.id);
    if (queued) this.roomQueue.set(task.id, task.depth);
    try {
      let cell: LiveCell;
      try {
        const hash = await this.ensureImage(agent, task);
        await this.syncSkills(agent);
        if (signal.aborted) throw new Error('cancelled');
        cell = await this.cellFor(task, agent, hash, signal);
      } finally {
        if (queued) {
          this.roomQueue.delete(task.id);
          this.roomChanged();
        }
      }
      // Cancelled while waiting for room or while the cell came up: the turn must not run.
      if (signal.aborted) throw new Error('cancelled');
      const turnId = `turn-${Date.now().toString(36)}`;
      const onAbort = () => cell.session.cancel(turnId);
      signal.addEventListener('abort', onAbort, { once: true });
      const limit = this.opts.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
      const clock = new TurnClock(limit, () => {
        timedOut = true;
        cell.session.cancel(turnId);
        // A runner that ignores the cancel loses its cell.
        setTimeout(() => this.closeCell(task.id, 'turn timed out'), 10_000).unref();
      });
      this.clocks.set(task.id, clock);
      const prompt = instructions(agent);
      // Without the extra context the turn still runs, on the user's text alone.
      const input = this.opts.turnInput
        ? await Promise.resolve()
            .then(() => this.opts.turnInput!(agent, job.text))
            .catch(() => job.text)
        : job.text;
      try {
        for await (const event of cell.session.run({
          turn: turnId,
          input: cell.fresh ? this.startOver(task, input) : input,
          resumeId: cell.fresh ? undefined : (task.resumeId ?? undefined),
          options: {
            model: agent.model,
            effort: agent.effort,
            instructions: prompt.text,
            instructionsMode: prompt.mode,
            sandbox: agent.sandbox,
            workdir: WORKDIR,
          },
        })) {
          if (event.type === 'session.started') {
            cell.fresh = false;
            this.opts.store.setResumeId(task.id, event.resumeId);
            task = { ...task, resumeId: event.resumeId };
          }
          if (event.type === 'message') reply = event.text;
          if (event.type === 'error' && event.fatal) failure = event.message;
          this.record(task, event);
        }
      } finally {
        clock.stop();
        this.clocks.delete(task.id);
        signal.removeEventListener('abort', onAbort);
        cell.lastUsed = Date.now();
        this.armIdle(task.id);
      }
    } catch (err) {
      failure = signal.aborted ? 'cancelled' : (err as Error).message;
      this.record(task, { type: 'error', message: failure.slice(0, 60_000), fatal: true });
    }
    if (signal.aborted) {
      this.closeCell(task.id, 'task cancelled');
      return this.finish(task.id, 'cancelled', reply || 'cancelled');
    }
    if (timedOut) {
      const minutes = Math.round((this.opts.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS) / 60_000);
      const message = `turn timed out after ${minutes} min`;
      this.record(task, { type: 'error', message, fatal: true });
      return this.finish(task.id, 'failed', reply ? `${reply}\n\n(${message})` : message);
    }
    if (failure !== undefined && !reply) return this.finish(task.id, 'failed', failure);
    this.finish(task.id, failure === undefined ? 'done' : 'failed', reply || failure || '');
  }

  // ── images and cells ─────────────────────────────────────

  private skillDigests = new Map<string, string>();

  /** Sends the agent's skills to the guest when they changed since the last cell. */
  private async syncSkills(agent: ResolvedAgent): Promise<void> {
    if (!this.opts.skills) return;
    if (!agent.skills.length && !this.skillDigests.has(agent.id)) return;
    const { files, digest } = this.opts.skills.bundle(agent.skills);
    if (this.skillDigests.get(agent.id) === digest) return;
    await this.opts.guest.setSkills(agent.id, agent.skills.length ? files : {});
    this.skillDigests.set(agent.id, digest);
  }

  private async ensureImage(agent: ResolvedAgent, task: TaskRow): Promise<string> {
    const image = loadImage(agent.image, this.opts.layout);
    const build = async (
      id: string,
      hash: string,
      recipe?: { packages: string[]; run: string[] },
    ) => {
      const key = `${id}@${hash}`;
      let pending = this.builds.get(key);
      if (!pending) {
        pending = (async () => {
          if (await this.opts.guest.imageStatus(id, hash)) return;
          this.record(task, {
            type: 'notice',
            text:
              hash === 'runtime'
                ? `Installing ${agent.runtime} in the cell image, once; this can take a few minutes.`
                : `Building image "${id}"; this can take a few minutes.`,
          });
          const meta = await this.opts.guest.buildImage(id, hash, recipe);
          this.record(task, {
            type: 'notice',
            text: `Image "${id}" prepared in ${meta.seconds}s (${Math.round(meta.size / 1e6)} MB).`,
          });
        })().finally(() => this.builds.delete(key));
        this.builds.set(key, pending);
      }
      await pending;
    };
    await build(BASE_IMAGE, 'base');
    // Each runtime is a layer of its own, built the first time an agent of that runtime runs.
    await build(runtimeImage(agent.runtime), 'runtime');
    if (image.id !== BASE_IMAGE) {
      await build(image.id, image.hash, { packages: image.recipe.packages, run: image.recipe.run });
    }
    return image.hash;
  }

  private async cellFor(
    task: TaskRow,
    agent: TaskAgent,
    hash: string,
    signal: AbortSignal,
  ): Promise<LiveCell> {
    const key = cellKey(agent, hash);
    const existing = this.cells.get(task.id);
    if (existing && !existing.session.ending && existing.key === key) {
      clearTimeout(existing.idle);
      // `idle` means "has a live idle timer": a stale handle would let the room-making loop
      // and places() take this cell as idle and close it mid-turn.
      existing.idle = undefined;
      return existing;
    }
    if (existing) await this.closeCell(task.id, 'agent settings changed');
    // At most `maxCells` cells work at once and CELL_CEILING are alive, counting those still
    // closing. A cell whose turn waits for a task it delegated is alive but not working, so the
    // delegated task can start. Delegated tasks go before the tasks that wait on them (deeper
    // first), then first come, first served. Make room by closing the longest-idle cell, or wait.
    let waitingSince = 0;
    if (!this.roomQueue.has(task.id)) this.roomQueue.set(task.id, task.depth);
    // A cancel must wake the wait below, or the turn would still start when a cell frees.
    const onAbort = () => this.roomChanged();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      while (!this.hasRoom(task)) {
        if (signal.aborted) throw new Error('cancelled');
        const idle = [...this.cells.entries()]
          .filter(([, c]) => c.idle)
          .sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
        if (idle && !this.outranked(task)) {
          await this.closeCell(idle[0], 'making room for another task');
          continue;
        }
        if (!waitingSince) {
          waitingSince = Date.now();
          this.notice(
            task.id,
            this.busy() < this.maxCells() && this.occupied() < CELL_CEILING
              ? 'waiting for a free cell: delegated tasks and earlier tasks go first'
              : `waiting for a free cell: ${this.busy()} of ${this.maxCells()} are working`,
          );
        }
        // Bounded: tasks waiting on each other's delegations must not wait for ever.
        const left = waitingSince + (this.opts.roomWaitMs ?? ROOM_WAIT_MS) - Date.now();
        if (left <= 0) {
          throw new Error(
            `TOO_MANY_CELLS: no cell became free for ${Math.round((this.opts.roomWaitMs ?? ROOM_WAIT_MS) / 60_000)} minutes (${this.busy()} working, ${this.occupied()} alive; maxCells ${this.maxCells()}); try again when a task finishes`,
          );
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, left);
          timer.unref();
          this.roomWaiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      // Out of line as soon as it has room (or gave up): the cell starts below without a pause,
      // so no other task can take that room first.
      this.roomQueue.delete(task.id);
      this.roomChanged();
    }
    if (this.opts.guest.transport?.startTimeoutMs)
      this.notice(
        task.id,
        'starting a sandbox for this task; the first one can take a few minutes',
      );
    const child = this.opts.guest.startCell({
      task: task.id,
      agent: agent.id,
      image: agent.image,
      hash,
      connectors: agent.connectors,
      sandbox: agent.sandbox,
      runtime: agent.runtime,
      ask: Object.entries(agent.approvals)
        .filter(([, mode]) => mode === 'ask')
        .map(([connector]) => connector),
      auto: SOCIAL_CONNECTORS.filter((c) => agent.approvals[c] === 'auto'),
      egress: agent.egress,
      highRiskDisabled: agent.highRisk.disable,
      accounts: agent.accounts,
      ...(agent.step
        ? {
            access: {
              levels: Object.fromEntries(
                Object.entries(agent.step.access).filter(
                  (e): e is [string, 'read' | 'comment'] => e[1] === 'read' || e[1] === 'comment',
                ),
              ),
              commentOn: agent.step.commentOn,
            },
          }
        : {}),
    });
    const session = new CellSession(task.id, child, this.opts.guest.transport?.startTimeoutMs);
    // The cell belongs to this task; its tool calls act as this task's agent.
    session.toolHandler = (frame) => {
      const context = { task: this.getTask(task.id), agent: this.agentFor(this.getTask(task.id)) };
      const relayed = this.opts.worker?.().relay(context.task, context.agent, frame);
      if (relayed) return relayed.finally(this.block(task.id));
      return this.tools.call(context, frame.tool, frame.args);
    };
    const cell: LiveCell = { session, agentId: agent.id, key, lastUsed: Date.now() };
    this.cells.set(task.id, cell);
    session.on('exit', (reason) => {
      if (this.cells.get(task.id) === cell) this.cells.delete(task.id);
      clearTimeout(cell.idle);
      this.roomChanged();
      this.log(`cell ${task.id} ended: ${reason}`);
    });
    const version = await session.ready;
    this.log(`cell ${task.id} ready (${version})`);
    const files = this.opts.files?.();
    if (task.resumeId && files && !files.saved(task.id)) {
      cell.fresh = true;
      this.notice(
        task.id,
        'the earlier sandbox was deleted with its files and conversation: going on in a new one, from the first request and the last answer',
      );
    }
    return cell;
  }

  /** Whether the task's files outlive its sandbox: its agent, role or conductor asked for it. */
  keepsFiles(taskId: string): boolean {
    const agent = this.agentFor(this.getTask(taskId));
    return agent.keepFiles || agent.step?.role?.keepFiles === true;
  }

  /** Where a task runs and what becomes of its files, or null where it has no sandbox here. */
  sandboxOf(taskId: string): TaskSandbox | null {
    const task = this.getTask(taskId);
    const files = this.opts.files?.();
    // A mirror and a team task run on another machine, which knows about their files.
    if (!files || task.peer?.kind === 'mirror' || task.execution) return null;
    return {
      place: files.remote(task.id, task.agentId) ? 'remote' : 'local',
      keepsFiles: this.keepsFiles(task.id),
      emptied: !!task.resumeId && !this.cells.has(task.id) && !files.saved(task.id),
    };
  }

  /** What a task that goes on in an empty sandbox is told before `text`. */
  private startOver(task: TaskRow, text: string): string {
    const events = this.opts.store.events(task.id).map((e) => e.event);
    const first = events.find((e) => e.type === 'input');
    const last = events.findLast((e) => e.type === 'message');
    const part = (title: string, body?: string) =>
      body ? [`<${title}>\n${body.slice(0, 20_000)}\n</${title}>`] : [];
    return [
      'You worked on this task before, in a sandbox that was deleted with its files and your ' +
        'conversation. Only what you pushed or posted still exists: look there before you go on.',
      ...part('first-request', first?.type === 'input' ? first.text : undefined),
      ...part('your-last-answer', last?.type === 'message' ? last.text : undefined),
      `The new message:\n\n${text}`,
    ].join('\n\n');
  }

  private armIdle(taskId: string) {
    const cell = this.cells.get(taskId);
    if (!cell) return;
    clearTimeout(cell.idle);
    cell.idle = setTimeout(
      () => this.closeCell(taskId, 'idle timeout'),
      this.opts.idleMs ?? IDLE_MS,
    );
    cell.idle.unref();
    this.roomChanged();
  }

  /** Cells the guest counts: live ones and those still closing. */
  private occupied(): number {
    return (
      this.cells.size + [...this.closingTasks.keys()].filter((id) => !this.cells.has(id)).length
    );
  }

  /** Cells doing work: alive, minus those whose turn waits for a task it delegated. */
  private busy(): number {
    return this.occupied() - [...this.blocked.keys()].filter((id) => this.cells.has(id)).length;
  }

  maxCells(): number {
    return Math.min(this.opts.maxCells?.() ?? DEFAULT_MAX_CELLS, CELL_CEILING);
  }

  private hasRoom(task: TaskRow): boolean {
    return this.busy() < this.maxCells() && this.occupied() < CELL_CEILING && !this.outranked(task);
  }

  /** Cells a waiting task can take: the free places, plus the idle ones that can be closed. */
  private places(): number {
    const idle = [...this.cells.values()].filter((c) => c.idle).length;
    return Math.min(this.maxCells() - this.busy(), CELL_CEILING - this.occupied()) + idle;
  }

  /** Tasks waiting for a cell that go first: deeper delegations, then those that came earlier. */
  private ahead(task: TaskRow): number {
    let before = true;
    let n = 0;
    for (const [id, depth] of this.roomQueue) {
      if (id === task.id) before = false;
      else if (depth > task.depth || (before && depth === task.depth)) n++;
    }
    return n;
  }

  /**
   * Waits only when the tasks before it would take every place a cell could be had in. Order
   * alone must not hold a task back: a task joins the line before its image checks, and one
   * image build takes minutes, far longer than the wait a task gives up after.
   */
  private outranked(task: TaskRow): boolean {
    return this.ahead(task) >= this.places();
  }

  /** Tasks waiting for a cell, with their delegation depth. */
  private roomQueue = new Map<string, number>();
  /** Turns waiting for a task they delegated, by task; counted, as one turn may wait twice. */
  private blocked = new Map<string, number>();

  /** Time limits of the turns under way, by task. */
  private clocks = new Map<string, TurnClock>();

  /**
   * The task's turn waits for another task until the returned function is called: it does no work,
   * so it neither takes a place nor uses up its time.
   */
  private block(taskId: string): () => void {
    // This turn's: a wait may outlive a turn that was cancelled.
    const clock = this.clocks.get(taskId);
    clock?.pause();
    this.blocked.set(taskId, (this.blocked.get(taskId) ?? 0) + 1);
    this.roomChanged();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      clock?.resume();
      const n = (this.blocked.get(taskId) ?? 1) - 1;
      if (n > 0) this.blocked.set(taskId, n);
      else this.blocked.delete(taskId);
      this.roomChanged();
    };
  }

  private roomWaiters: (() => void)[] = [];

  /** Wakes tasks waiting for a cell, to check again (cells or settings changed). */
  roomChanged() {
    for (const resolve of this.roomWaiters.splice(0)) resolve();
  }

  /** Closes a task's cell now instead of at the idle timeout; one in a turn is left alone. */
  releaseCell(taskId: string): void {
    if (this.cells.get(taskId)?.idle) void this.closeCell(taskId, 'its workflow ended');
  }

  /**
   * Closes a task's cell. A live cell is scanned for real credential values first (the
   * credential invariant, checked on every cell rather than on request); the result goes to
   * the task's transcript, and a finding is reported. No longer reusable from the start.
   */
  closeCell(taskId: string, reason: string): Promise<void> {
    const cell = this.cells.get(taskId);
    // A cell already closing (a cancelled task's, say) is waited for, not taken as gone.
    if (!cell) return this.closingTasks.get(taskId) ?? Promise.resolve();
    clearTimeout(cell.idle);
    this.cells.delete(taskId);
    const closing = this.scanBeforeClose(taskId, cell)
      .finally(() => {
        cell.session.close(reason);
        // The VM refuses to purge an agent while a cell of it is still closing.
        return Promise.race([
          cell.session.exited(),
          sleep(CLOSE_WAIT_MS, undefined, { ref: false }),
        ]);
      })
      .then(() => this.saveAudit(taskId))
      .finally(() => {
        this.closing.delete(closing);
        if (this.closingTasks.get(taskId) === closing) this.closingTasks.delete(taskId);
        this.roomChanged();
      });
    this.closingTasks.set(taskId, closing);
    this.closing.add(closing);
    return closing;
  }

  private closing = new Set<Promise<void>>();
  private closingTasks = new Map<string, Promise<void>>();

  private async scanBeforeClose(taskId: string, cell: LiveCell): Promise<void> {
    if (this.opts.scanOnClose === false || cell.session.closed) return;
    // Nothing of it is kept, so there is nothing a credential could stay in.
    if (this.opts.files?.()?.discards(taskId)) return;
    const task = this.opts.store.getTask(taskId);
    if (!task) return;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timed out')), SCAN_TIMEOUT_MS);
    });
    try {
      const r = await Promise.race([this.opts.guest.scan(taskId), timeout]);
      if (!this.opts.store.getTask(taskId)) return; // deleted meanwhile
      if (r.clean) {
        this.record(task, {
          type: 'notice',
          text: `credential scan before closing the cell: clean (${r.files} files)`,
        });
      } else {
        const labels = [
          ...new Set(
            (r.findings as { credential?: unknown; where?: unknown }[]).map(
              (f) =>
                `${String(f.credential ?? 'credential').slice(0, 40)} in ${String(f.where ?? '?').slice(0, 80)}`,
            ),
          ),
        ].slice(0, 10);
        this.record(task, {
          type: 'error',
          message: `credential scan before closing the cell found real credential values: ${labels.join(', ')}`,
          fatal: false,
        });
        this.emit('scanFinding', { taskId, agentId: task.agentId, labels });
      }
      if (r.partial) {
        // A cell can drag the scan out with many or large files; the guest stops at its limits
        // and says so. Treated like a finding: recorded and notified, never silently clean.
        const reason = String(r.stopped_at ?? 'limit').slice(0, 20);
        this.record(task, {
          type: 'notice',
          text: `credential scan before closing the cell stopped at its ${reason} limit after ${r.files} files; what came after was not checked`,
        });
        this.emit('scanPartial', { taskId, agentId: task.agentId, files: r.files, reason });
      }
    } catch (err) {
      if (!this.opts.store.getTask(taskId)) return;
      this.record(task, {
        type: 'notice',
        text: `credential scan before closing the cell did not complete: ${(err as Error).message}`.slice(
          0,
          500,
        ),
      });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Saves the task's rows of the egress audit log in the store once its cell is closed, so its
   * access record outlives the log's rotation. Best effort: a later read saves them too.
   */
  private async saveAudit(taskId: string): Promise<void> {
    if (this.opts.scanOnClose === false) return;
    try {
      const r = await this.opts.guest.audit(taskId);
      if (this.opts.store.getTask(taskId)) this.opts.store.saveAuditRows(taskId, r.rows);
    } catch (err) {
      this.log(`audit rows of ${taskId} not saved: ${(err as Error).message}`);
    }
  }

  /** Marks tasks interrupted by a daemon restart as failed; their cells were reaped. */
  recoverInterrupted(): void {
    for (const task of this.opts.store.interrupted()) {
      if (task.peer?.kind === 'mirror') continue;
      const text = this.opts.team?.().resumeText(task.id);
      if (text !== undefined) {
        this.opts.store.setStatus(task.id, 'queued');
        this.enqueue(this.state(task.agentId), { taskId: task.id, text });
        continue;
      }
      this.record(task, {
        type: 'error',
        message: 'The daemon stopped while this task was running; send a follow-up to continue.',
        fatal: true,
      });
      this.finish(task.id, 'failed', 'interrupted by a daemon restart');
    }
  }

  /** Closes every cell, waiting for their scans up to SHUTDOWN_SCAN_MS. */
  suspend(): void {
    this.stopping = true;
  }

  async shutdown(): Promise<void> {
    this.suspend();
    for (const id of [...this.cells.keys()]) void this.closeCell(id, 'daemon stopping');
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled([...this.closing]),
      new Promise((r) => (timer = setTimeout(r, SHUTDOWN_SCAN_MS))),
    ]);
    clearTimeout(timer);
  }
}
