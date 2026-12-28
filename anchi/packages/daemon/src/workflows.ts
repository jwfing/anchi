import { randomBytes } from 'node:crypto';
import {
  advance,
  checkResult,
  type Decision,
  evaluateExpr,
  fillStep,
  type HomeLayout,
  listWorkflowIds,
  loadWorkflow,
  PULL_REQUEST_REF,
  type Runtime,
  startRun,
  type StepAccess,
  type WorkflowDefinition,
  type WorkflowRunStep,
  type WorkflowVars,
} from '@anchi/core';
import type { TaskRow, WorkflowInfo, WorkflowRun } from '@anchi/protocol';
import type { SandboxPlace } from './sandbox-settings.ts';
import type { Store } from './store.ts';

/** What a workflow's step gives its task, in place of what the agent's file grants. */
export interface TaskStep {
  /** The workflow run it belongs to; none for a task agent a conductor made. */
  run?: string;
  /** What the conductor chose beside the access. */
  role?: {
    runtime: Runtime;
    repository: string | null;
    keepFiles?: boolean;
    place?: SandboxPlace;
  };
  access: StepAccess;
  commentOn: string | null;
  result: WorkflowRunStep['result'];
}

/** A run as stored: `awaiting` is the task whose turn it waits for. */
interface SavedRun extends Omit<WorkflowRun, 'vars'> {
  def: WorkflowDefinition;
  vars: WorkflowVars;
  awaiting: string | null;
  prompt: string;
  /** Turns started again for this step: after a restart, or because no result was handed in. */
  again: { restart: number; result: number };
  waitUntil: number;
  /**
   * Stopped for a login only the user can renew, and goes on by itself once it works: with the
   * task it interrupted, or with the step it did not start.
   */
  login?: { task: string | null; note?: string } | null;
}

export interface PullRequestCheck {
  repo: string;
  head: string;
  base: string;
  state: string;
  draft: boolean;
  checks: string;
  protected: string[];
}

export interface WorkflowHost {
  layout: HomeLayout;
  store: Store;
  createTask(agent: string, text: string, step: TaskStep): TaskRow;
  sendTask(task: string, text: string, step: TaskStep): TaskRow;
  retryTask(task: string): TaskRow;
  cancelTask(task: string): void;
  /** Closes the task's cell if no turn runs in it; its files are kept as after any close. */
  releaseTask(task: string): void;
  wait(task: string): Promise<TaskRow>;
  pullRequest(ref: string, protectedPaths: string[]): Promise<PullRequestCheck>;
  /** Why a step with this access cannot work now (a login that ended), or null. */
  unavailable?(access: StepAccess): string | null;
  changed(run: WorkflowRun): void;
  log(text: string): void;
  /** How often a pending check is read again. */
  pollMs?: number;
}

const RESTARTS_MAX = 3;
const CHECK_FAILURES_MAX = 5;
const HISTORY_MAX = 200;
const RUN_ID = /^w-[0-9a-f]{10}$/;

export const handIn = (spec: WorkflowRunStep['result']) =>
  Object.keys(spec).length
    ? '\n\nWhen the work is done, hand in the result with the tool `anchi_submit_result`; the ' +
      'one who gave you this work reads that, not only your reply. Its fields:\n' +
      Object.entries(spec)
        .map(([k, t]) => `- ${k}: ${Array.isArray(t) ? `one of ${t.join(', ')}` : NOTES[t]}`)
        .join('\n')
    : '';
const NOTES = {
  text: 'text',
  number: 'a number',
  boolean: 'true or false',
  commit: 'the full 40-character commit SHA',
  'pull-request': 'the pull request as owner/repo#number',
};

/**
 * Runs workflows: starts each step's task, waits for it, and lets the engine decide what is next.
 * A run is saved in the same transaction as the task it starts, so after a restart it goes on
 * from its row; nothing is decided twice.
 */
export class WorkflowRuns {
  private stopping = false;
  private timers = new Map<string, NodeJS.Timeout>();

  constructor(private host: WorkflowHost) {}

  list(): WorkflowInfo[] {
    return listWorkflowIds(this.host.layout).map((id) => {
      try {
        const def = loadWorkflow(id, this.host.layout);
        return {
          id,
          description: def.description,
          input: Object.entries(def.input).map(([name, i]) => ({ name, required: i.required })),
        };
      } catch (err) {
        return { id, description: '', input: [], error: (err as Error).message.slice(0, 2000) };
      }
    });
  }

  runs(limit = 50): WorkflowRun[] {
    return this.host.store.workflowRuns<SavedRun>(limit).map(view);
  }

  get(id: string): WorkflowRun {
    return view(this.load(id));
  }

  start(workflow: string, input: Record<string, string>): WorkflowRun {
    const def = loadWorkflow(workflow, this.host.layout);
    const now = Date.now();
    const run: SavedRun = {
      id: `w-${randomBytes(5).toString('hex')}`,
      workflow,
      status: 'running',
      state: null,
      reason: null,
      steps: [],
      createdAt: now,
      updatedAt: now,
      def,
      vars: {},
      awaiting: null,
      prompt: '',
      again: { restart: 0, result: 0 },
      waitUntil: 0,
    };
    const decision = startRun(def, input);
    this.host.store.transaction(() => this.apply(run, decision));
    this.follow(run);
    return view(run);
  }

  cancel(id: string): WorkflowRun {
    const run = this.load(id);
    if (run.status !== 'running' && run.status !== 'needs-you')
      throw new Error(`${id} is ${run.status}`);
    const { awaiting } = run;
    this.end(run, 'cancelled', 'cancelled');
    clearTimeout(this.timers.get(id));
    if (awaiting) this.host.cancelTask(awaiting);
    return view(run);
  }

  /** Runs a stopped run's last step again, or the step `state`, with what it knows so far. */
  resume(id: string, state?: string, note?: string): WorkflowRun {
    const run = this.load(id);
    if (run.status !== 'needs-you' && run.status !== 'failed')
      throw new Error(`${id} is ${run.status}; only one that stopped can be resumed`);
    const at = state ?? run.state ?? '';
    const step = Object.hasOwn(run.def.states, at) ? run.def.states[at]! : undefined;
    if (!step?.run && !step?.check) throw new Error(`"${at}" is not a step of this workflow`);
    run.status = 'running';
    run.reason = null;
    this.host.store.transaction(() =>
      this.apply(run, { kind: 'step', state: at, step, vars: run.vars, path: [at] }, note),
    );
    this.follow(run);
    return view(run);
  }

  /** The login a step's task needs does not work: stops the run until `loginRestored`. */
  loginNeeded(task: string, reason: string): boolean {
    const step = this.host.store.taskStep<TaskStep>(task);
    const run = step?.run ? this.host.store.workflowRun<SavedRun>(step.run) : undefined;
    if (!run || run.status !== 'running' || run.awaiting !== task) return false;
    // Its work is done; what still fails after that does not matter.
    if (this.host.store.taskResult(task)) return false;
    run.login = { task };
    this.end(run, 'needs-you', reason);
    this.host.cancelTask(task);
    return true;
  }

  /** Goes on with the runs that stopped for a login. */
  loginRestored(): void {
    for (const { id, login } of this.host.store.workflowRuns<SavedRun>(500, 'needs-you')) {
      if (!login) continue;
      if (login.task === null) {
        this.resume(id, undefined, login.note);
        continue;
      }
      const { task } = login;
      // The turn it interrupted may still be ending.
      void this.host
        .wait(task)
        .then(() => new Promise((resolve) => setImmediate(resolve)))
        .then(() => this.goOn(id, task))
        .catch((err: Error) => this.host.log(`workflow ${id}: ${err.message}`));
    }
  }

  private goOn(id: string, task: string): void {
    const run = this.host.store.workflowRun<SavedRun>(id);
    if (this.stopping || run?.status !== 'needs-you' || run.login?.task !== task) return;
    const step = this.host.store.taskStep<TaskStep>(task)!;
    this.host.store.transaction(() => {
      run.login = null;
      run.status = 'running';
      run.reason = null;
      run.awaiting = task;
      this.host.sendTask(
        task,
        'You were interrupted because a login had ended. The user has renewed it. Continue where ' +
          `you stopped: check the state of your work first.${handIn(step.result)}`,
        step,
      );
      this.save(run);
    });
    this.host.log(`workflow ${run.id} (${run.workflow}) goes on: the login works again`);
    this.follow(run);
  }

  /** An agent hands in the result of the step its task runs; the last one counts. */
  submit(task: string, given: unknown): { ok: true } {
    const step = this.host.store.taskStep<TaskStep>(task);
    const run = step?.run ? this.host.store.workflowRun<SavedRun>(step.run) : undefined;
    if (!step || !run || run.status !== 'running' || run.awaiting !== task)
      throw new Error('no workflow waits for a result of this task');
    const checked = checkResult(step.result, given);
    if ('error' in checked) throw new Error(checked.error);
    this.host.store.setTaskResult(task, checked.values);
    return { ok: true };
  }

  /** Goes on with the runs a previous daemon left; call after its tasks were marked. */
  recoverAll(): void {
    for (const run of this.host.store.workflowRuns<SavedRun>(500, 'running')) this.recover(run);
  }

  stop(): void {
    this.stopping = true;
    for (const t of this.timers.values()) clearTimeout(t);
  }

  // ── steps ────────────────────────────────────────────────

  /** Saves the decision, with the task it starts; the caller's transaction covers both. */
  private apply(run: SavedRun, d: Decision, note?: string): void {
    run.vars = d.vars;
    run.awaiting = null;
    run.login = null;
    run.again = { restart: 0, result: 0 };
    if (d.kind === 'end') return this.end(run, d.outcome, d.reason);
    run.state = d.state;
    run.waitUntil = Date.now() + (d.step.check?.minutes ?? 0) * 60_000;
    let task: TaskRow | undefined;
    if (d.step.run) {
      const reason = this.host.unavailable?.(d.step.run.access);
      if (reason) {
        run.login = { task: null, ...(note ? { note } : {}) };
        return this.end(run, 'needs-you', reason);
      }
      try {
        task = this.startTask(run, d.step.run, note);
      } catch (err) {
        return this.end(run, 'needs-you', `${d.state}: ${(err as Error).message}`);
      }
      run.awaiting = task.id;
    }
    run.steps.push({ state: d.state, task: task?.id ?? null, startedAt: Date.now() });
    run.steps.splice(0, run.steps.length - HISTORY_MAX);
    this.save(run);
  }

  private startTask(run: SavedRun, spec: WorkflowRunStep, note?: string): TaskRow {
    let commentOn: string | null = null;
    if (spec.pullRequest !== undefined) {
      const ref = evaluateExpr(spec.pullRequest, { vars: run.vars, limits: run.def.limits });
      if (typeof ref !== 'string' || !PULL_REQUEST_REF.test(ref))
        throw new Error('there is no pull request to work on');
      commentOn = ref;
    }
    const step: TaskStep = { run: run.id, access: spec.access, commentOn, result: spec.result };
    run.prompt =
      fillStep(run.def, run.vars, spec.prompt) +
      (note ? `\n\nFrom the user: ${note}` : '') +
      handIn(spec.result);
    const earlier =
      spec.continue && run.steps.findLast((s) => s.state === spec.continue && s.task)?.task;
    return earlier && this.host.store.getTask(earlier)
      ? this.host.sendTask(earlier, run.prompt, step)
      : this.host.createTask(spec.agent, run.prompt, step);
  }

  /** Waits for what the run awaits, then decides; errors stop the run, never the daemon. */
  private follow(run: SavedRun): void {
    if (this.stopping || run.status !== 'running') return;
    if (!run.awaiting) return this.later(run.id, 0);
    const task = run.awaiting;
    void this.host
      .wait(task)
      // Not at once: the hub still counts the turn that just ended as this task's.
      .then((row) => new Promise<TaskRow>((resolve) => setImmediate(() => resolve(row))))
      .then((row) => this.settled(run.id, row))
      .catch((err: Error) => this.fail(run.id, err));
  }

  private settled(id: string, row: TaskRow, cutOff = false): void {
    if (this.stopping) return;
    const run = this.host.store.workflowRun<SavedRun>(id);
    if (!run || run.status !== 'running' || run.awaiting !== row.id) return;
    if (row.status === 'cancelled')
      return this.end(run, 'needs-you', `${row.id} was cancelled; resume to run the step again`);
    const values = this.host.store.taskResult(row.id);
    const step = this.host.store.taskStep<TaskStep>(row.id);
    const wanted = step && Object.keys(step.result).length > 0;
    if (cutOff && !values && run.again.restart < RESTARTS_MAX)
      return this.again(run, row, 'restart');
    if (row.status === 'done' && wanted && !values && !run.again.result)
      return this.again(run, row, 'result');
    // A result handed in counts even when the turn failed after it.
    const ok = wanted ? values !== undefined : row.status === 'done';
    const error = ok ? null : (row.result ?? `the task ${row.status}`).slice(0, 2000);
    this.decide(run, { ...values, ok, error });
  }

  private again(run: SavedRun, row: TaskRow, why: 'restart' | 'result'): void {
    const step = this.host.store.taskStep<TaskStep>(row.id)!;
    this.host.store.transaction(() => {
      run.again[why]++;
      if (why === 'result')
        this.host.sendTask(
          row.id,
          `You did not hand in a result, and the workflow waits for it.${handIn(step.result)}`,
          step,
        );
      // Without a session the agent never saw the request.
      else if (row.resumeId && row.status === 'failed') this.host.retryTask(row.id);
      else this.host.sendTask(row.id, run.prompt, step);
      this.save(run);
    });
    this.follow(run);
  }

  private decide(run: SavedRun, result: Record<string, unknown> & { ok: boolean }): void {
    let decision: Decision;
    try {
      decision = advance(run.def, run.state!, run.vars, result);
    } catch (err) {
      return this.end(run, 'failed', (err as Error).message);
    }
    this.host.store.transaction(() => this.apply(run, decision));
    this.follow(run);
  }

  private later(id: string, ms: number, failures = 0): void {
    clearTimeout(this.timers.get(id));
    this.timers.set(
      id,
      setTimeout(() => {
        this.timers.delete(id);
        void this.check(id, failures).catch((err: Error) => this.fail(id, err));
      }, ms),
    );
  }

  private async check(id: string, failures: number): Promise<void> {
    const run = this.host.store.workflowRun<SavedRun>(id);
    if (!run || run.status !== 'running' || run.awaiting || this.stopping) return;
    const spec = run.def.states[run.state!]!.check!;
    const ref = evaluateExpr(spec.pullRequest, { vars: run.vars, limits: run.def.limits });
    let facts: PullRequestCheck | undefined;
    let error = 'there is no pull request to check';
    if (typeof ref === 'string' && PULL_REQUEST_REF.test(ref)) {
      try {
        facts = await this.host.pullRequest(ref, spec.protected);
      } catch (err) {
        error = (err as Error).message;
        if (failures + 1 < CHECK_FAILURES_MAX && !this.stopping)
          return this.later(id, this.host.pollMs ?? 60_000, failures + 1);
      }
    }
    // Cancelled or resumed while GitHub answered.
    const now = this.host.store.workflowRun<SavedRun>(id);
    if (this.stopping || now?.status !== 'running' || now.updatedAt !== run.updatedAt) return;
    if (facts?.checks === 'pending' && facts.state === 'open' && Date.now() < run.waitUntil)
      return this.later(id, this.host.pollMs ?? 60_000);
    this.decide(run, facts ? { ...facts, ok: true, error: null } : { ok: false, error });
  }

  private recover(run: SavedRun): void {
    if (!run.awaiting) return this.follow(run);
    const row = this.host.store.getTask(run.awaiting);
    if (!row) return this.end(run, 'needs-you', `${run.awaiting} was deleted`);
    if (row.status === 'queued' || row.status === 'running') return this.follow(run);
    try {
      // An end this daemon's predecessor did not act on: it was stopping when the turn ended.
      this.settled(run.id, row, row.status === 'failed');
    } catch (err) {
      this.fail(run.id, err as Error);
    }
  }

  // ── rows ─────────────────────────────────────────────────

  private load(id: string): SavedRun {
    const run = RUN_ID.test(id) ? this.host.store.workflowRun<SavedRun>(id) : undefined;
    if (!run) throw new Error(`no workflow run ${JSON.stringify(id.slice(0, 40))}`);
    return run;
  }

  private save(run: SavedRun): void {
    run.updatedAt = Math.max(Date.now(), run.updatedAt + 1);
    this.host.store.saveWorkflowRun(run);
    this.host.changed(view(run));
  }

  private end(run: SavedRun, status: WorkflowRun['status'], reason: string): void {
    run.status = status;
    run.reason = reason.slice(0, 2000);
    run.awaiting = null;
    this.save(run);
    this.host.log(`workflow ${run.id} (${run.workflow}) ${status}: ${run.reason}`);
    // One that waits for the user may go on soon: its cells keep the usual idle time.
    if (status === 'needs-you') return;
    for (const task of new Set(run.steps.map((s) => s.task))) if (task) this.host.releaseTask(task);
  }

  private fail(id: string, err: Error): void {
    if (this.stopping) return;
    this.host.log(`workflow ${id}: ${err.message}`);
    const run = this.host.store.workflowRun<SavedRun>(id);
    if (run?.status === 'running') this.end(run, 'needs-you', err.message);
  }
}

function view(run: SavedRun): WorkflowRun {
  const { id, workflow, status, state, reason, steps, createdAt, updatedAt, vars } = run;
  return { id, workflow, status, state, reason, steps, createdAt, updatedAt, vars };
}
