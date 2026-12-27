import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  executionSchema,
  peerTaskInfoSchema,
  type PeerTaskInfo,
  teamOriginSchema,
  type Execution,
  type TeamOrigin,
} from '@anchi/protocol';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  RuntimeEvent,
  StoredEvent,
  TaskQuery,
  TaskRow,
  TaskStatus,
  UsageGroup,
  UsageRow,
} from '@anchi/protocol';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS team_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  trigger TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  resume_id TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  result TEXT,
  links TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS tasks_agent ON tasks(agent_id, created_at DESC);
CREATE INDEX IF NOT EXISTS tasks_created ON tasks(created_at DESC);
CREATE TABLE IF NOT EXISTS trigger_state (
  key TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  next_run INTEGER,
  last_run INTEGER,
  last_result TEXT,
  baseline INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS trigger_seen (
  key TEXT NOT NULL,
  item TEXT NOT NULL,
  task_id TEXT,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (key, item)
);
CREATE TABLE IF NOT EXISTS events (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (task_id, seq)
);
-- Tokens per turn and model. Kept when tasks are deleted: totals cover the history.
CREATE TABLE IF NOT EXISTS turn_usage (
  ts INTEGER NOT NULL,
  task_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  runtime TEXT NOT NULL,
  model TEXT NOT NULL,
  input INTEGER NOT NULL DEFAULT 0,
  cached_input INTEGER NOT NULL DEFAULT 0,
  cache_write INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0,
  reasoning INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS turn_usage_ts ON turn_usage(ts);
-- The last running totals a session reported per model, to turn the next ones into a turn's use.
CREATE TABLE IF NOT EXISTS usage_snapshot (
  task_id TEXT NOT NULL,
  model TEXT NOT NULL,
  totals TEXT NOT NULL,
  PRIMARY KEY (task_id, model)
);
-- A task's rows of the egress audit log, saved when its cell closes and when they are read, so
-- they outlive the log's rotation. Deleted with the task.
CREATE TABLE IF NOT EXISTS audit_rows (
  task_id TEXT NOT NULL,
  ts REAL NOT NULL,
  row TEXT NOT NULL,
  PRIMARY KEY (task_id, row)
);
CREATE INDEX IF NOT EXISTS audit_rows_ts ON audit_rows(ts);
CREATE TABLE IF NOT EXISTS workflow_runs (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  value TEXT NOT NULL
);
-- What a workflow's step gave its task (its access replaces the agent's), and what came back.
CREATE TABLE IF NOT EXISTS task_steps (
  task_id TEXT PRIMARY KEY,
  step TEXT NOT NULL,
  result TEXT
);
`;

/** Saved audit rows kept per task; the oldest go first. */
export const AUDIT_SAVED_MAX = 5000;

/** Token counts of one turn and model. */
export interface TurnUsage {
  input: number;
  cachedInput: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  costUsd: number;
}
const USAGE_FIELDS = [
  'input',
  'cachedInput',
  'cacheWrite',
  'output',
  'reasoning',
  'costUsd',
] as const;
const BY: Record<UsageGroup, string> = {
  agent: 'agent_id',
  runtime: 'runtime',
  model: 'model',
  day: "date(ts / 1000, 'unixepoch', 'localtime')",
};

/** Events kept per task; the oldest are dropped beyond this (bounded session view). */
export const MAX_EVENTS_PER_TASK = 5000;
/** Most events in one `tasks.events` page. */
export const EVENTS_PAGE_LIMIT = 500;
/** Payload characters per page; at three UTF-8 bytes each it stays well inside a frame. */
const EVENTS_PAGE_CHARS = 1024 * 1024;
export const MAX_RESULT_CHARS = 8000;

function rowToTask(r: Record<string, unknown>): TaskRow {
  return {
    ...(r.peer ? { peer: peerTaskInfoSchema.parse(JSON.parse(String(r.peer))) } : {}),
    ...(r.execution ? { execution: executionSchema.parse(JSON.parse(String(r.execution))) } : {}),
    ...(r.team_origin
      ? { teamOrigin: teamOriginSchema.parse(JSON.parse(String(r.team_origin))) }
      : {}),
    id: r.id as string,
    agentId: r.agent_id as string,
    trigger: r.trigger as string,
    title: r.title as string,
    status: r.status as TaskStatus,
    resumeId: (r.resume_id as string | null) ?? null,
    runtime: (r.runtime as string | null) ?? null,
    createdAt: r.created_at as number,
    startedAt: (r.started_at as number | null) ?? null,
    finishedAt: (r.finished_at as number | null) ?? null,
    result: (r.result as string | null) ?? null,
    links: JSON.parse((r.links as string) || '[]') as string[],
    parentId: (r.parent_id as string | null) ?? null,
    rootId: ((r.root_id as string | null) ?? r.id) as string,
    depth: (r.depth as number | null) ?? 0,
    turns: (r.turns as number | null) ?? 0,
    inputTokens: (r.input_tokens as number | null) ?? 0,
    outputTokens: (r.output_tokens as number | null) ?? 0,
  };
}

/** http(s) URLs in agent output, for the task list. */
export function extractLinks(text: string): string[] {
  const found = text.match(/https?:\/\/[^\s<>()"'`\]]+/g) ?? [];
  return [...new Set(found.map((u) => u.replace(/[.,;:!?]+$/, '')))].slice(0, 10);
}

export interface TriggerState {
  key: string;
  agentId: string;
  nextRun: number | null;
  lastRun: number | null;
  lastResult: string | null;
  /** Polls: the first poll recorded what already existed, without starting tasks. */
  baseline: boolean;
}

export class Store {
  private db: DatabaseSync;
  private transactionDepth = 0;

  constructor(file: string) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /** Columns added after phase 1; existing databases gain them in place. */
  private migrate() {
    const have = new Set(
      this.db
        .prepare('PRAGMA table_info(tasks)')
        .all()
        .map((c) => c.name as string),
    );
    const add: [string, string][] = [
      ['execution', 'TEXT'],
      ['team_origin', 'TEXT'],
      ['peer', 'TEXT'],
      ['parent_id', 'TEXT'],
      ['root_id', 'TEXT'],
      ['depth', 'INTEGER NOT NULL DEFAULT 0'],
      ['turns', 'INTEGER NOT NULL DEFAULT 0'],
      ['input_tokens', 'INTEGER NOT NULL DEFAULT 0'],
      ['output_tokens', 'INTEGER NOT NULL DEFAULT 0'],
      // The runtime a task's session belongs to (null for tasks from before it was recorded).
      ['runtime', 'TEXT'],
    ];
    for (const [name, type] of add) {
      if (!have.has(name)) this.db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${type}`);
    }
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS tasks_parent ON tasks(parent_id); CREATE INDEX IF NOT EXISTS tasks_root ON tasks(root_id);',
    );
  }

  close(): void {
    this.db.close();
  }

  /** The node identity survives reconnects and is independent of a saved server's display name. */
  nodeId(): string {
    const existing = this.teamGet('node', z.string().regex(/^[0-9a-f]{32}$/));
    if (existing) return existing;
    const id = randomBytes(16).toString('hex');
    this.teamPut('node', id);
    return id;
  }

  transaction<T>(run: () => T): T {
    if (this.transactionDepth) return run();
    this.db.exec('BEGIN IMMEDIATE');
    this.transactionDepth++;
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.transactionDepth--;
    }
  }

  teamGet<T>(key: string, schema: z.ZodType<T>): T | undefined {
    const row = this.db.prepare('SELECT value FROM team_state WHERE key = ?').get(key);
    return row ? schema.parse(JSON.parse(String(row.value))) : undefined;
  }

  teamPut(key: string, value: unknown): void {
    this.db
      .prepare(
        'INSERT INTO team_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(key, JSON.stringify(value));
  }

  teamEntries<T>(prefix: string, schema: z.ZodType<T>): T[] {
    return this.db
      .prepare('SELECT value FROM team_state WHERE substr(key, 1, ?) = ?')
      .all(prefix.length, prefix)
      .map((row) => schema.parse(JSON.parse(String(row.value))));
  }

  teamDeletePrefix(prefix: string): void {
    this.db
      .prepare('DELETE FROM team_state WHERE substr(key, 1, ?) = ?')
      .run(prefix.length, prefix);
  }

  setExecution(id: string, execution: Execution): void {
    this.db
      .prepare('UPDATE tasks SET execution = ? WHERE id = ?')
      .run(JSON.stringify(execution), id);
  }

  setPeer(id: string, info: PeerTaskInfo): void {
    this.db.prepare('UPDATE tasks SET peer = ? WHERE id = ?').run(JSON.stringify(info), id);
  }

  setPeerTurns(id: string, turns: number): void {
    this.db.prepare('UPDATE tasks SET turns = ? WHERE id = ?').run(turns, id);
  }

  setTeamOrigin(id: string, origin: TeamOrigin): void {
    this.db
      .prepare('UPDATE tasks SET team_origin = ? WHERE id = ?')
      .run(JSON.stringify(origin), id);
  }

  /** Commit a tool's task mutation and its deduplication receipt together. */
  teamEffect(key: string | undefined, input: unknown, run: () => TaskRow): TaskRow {
    if (!key) return run();
    const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    return this.transaction(() => {
      const receipt = this.teamGet(
        `effect/${key}`,
        z.strictObject({ digest: z.string(), task: z.string() }),
      );
      if (receipt) {
        if (receipt.digest !== digest) throw new Error('TEAM_REQUEST_CONFLICT');
        const task = this.getTask(receipt.task);
        if (!task) throw new Error('TEAM_TASK_REMOVED');
        return task;
      }
      const task = run();
      this.teamPut(`effect/${key}`, { digest, task: task.id });
      return task;
    });
  }

  createTask(t: { agentId: string; trigger: string; title: string; parent?: TaskRow }): TaskRow {
    // Task ids name cells and guest units: lowercase, digits and "-".
    const id = `t-${randomBytes(5).toString('hex')}`;
    this.db
      .prepare(
        "INSERT INTO tasks (id, agent_id, trigger, title, status, created_at, parent_id, root_id, depth) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?)",
      )
      .run(
        id,
        t.agentId,
        t.trigger,
        t.title.replace(/\s+/g, ' ').slice(0, 120),
        Date.now(),
        t.parent?.id ?? null,
        t.parent?.rootId ?? id,
        t.parent ? t.parent.depth + 1 : 0,
      );
    return this.getTask(id)!;
  }

  // ── workflows ───────────────────────────────────────────

  saveWorkflowRun(run: { id: string; status: string; createdAt: number }): void {
    this.db
      .prepare(
        `INSERT INTO workflow_runs (id, status, created_at, value) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status = excluded.status, value = excluded.value`,
      )
      .run(run.id, run.status, run.createdAt, JSON.stringify(run));
  }

  workflowRun<T>(id: string): T | undefined {
    const r = this.db.prepare('SELECT value FROM workflow_runs WHERE id = ?').get(id);
    return r ? (JSON.parse(String(r.value)) as T) : undefined;
  }

  workflowRuns<T>(limit: number, status?: string): T[] {
    return this.db
      .prepare(
        'SELECT value FROM workflow_runs WHERE ? IS NULL OR status = ? ORDER BY created_at DESC LIMIT ?',
      )
      .all(status ?? null, status ?? null, limit)
      .map((r) => JSON.parse(String(r.value)) as T);
  }

  /** The step a task now runs; a result handed in for an earlier one is gone. */
  setTaskStep(taskId: string, step: unknown): void {
    this.db
      .prepare('INSERT OR REPLACE INTO task_steps (task_id, step, result) VALUES (?, ?, NULL)')
      .run(taskId, JSON.stringify(step));
  }

  taskStep<T>(taskId: string): T | undefined {
    const r = this.db.prepare('SELECT step FROM task_steps WHERE task_id = ?').get(taskId);
    return r ? (JSON.parse(String(r.step)) as T) : undefined;
  }

  setTaskResult(taskId: string, result: Record<string, unknown>): void {
    this.db
      .prepare('UPDATE task_steps SET result = ? WHERE task_id = ?')
      .run(JSON.stringify(result), taskId);
  }

  taskResult(taskId: string): Record<string, unknown> | undefined {
    const r = this.db.prepare('SELECT result FROM task_steps WHERE task_id = ?').get(taskId);
    return r?.result ? (JSON.parse(String(r.result)) as Record<string, unknown>) : undefined;
  }

  // ── triggers ────────────────────────────────────────────

  triggerState(key: string): TriggerState | undefined {
    const r = this.db.prepare('SELECT * FROM trigger_state WHERE key = ?').get(key);
    return r
      ? {
          key,
          agentId: r.agent_id as string,
          nextRun: (r.next_run as number | null) ?? null,
          lastRun: (r.last_run as number | null) ?? null,
          lastResult: (r.last_result as string | null) ?? null,
          baseline: r.baseline === 1,
        }
      : undefined;
  }

  saveTriggerState(s: TriggerState): void {
    this.db
      .prepare(
        `INSERT INTO trigger_state (key, agent_id, next_run, last_run, last_result, baseline)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET next_run = excluded.next_run, last_run = excluded.last_run,
           last_result = excluded.last_result, baseline = excluded.baseline`,
      )
      .run(
        s.key,
        s.agentId,
        s.nextRun,
        s.lastRun,
        s.lastResult?.slice(0, 500) ?? null,
        s.baseline ? 1 : 0,
      );
  }

  /** Records an item; false if this trigger saw it before (each item starts one task at most). */
  markSeen(key: string, item: string, taskId: string | null = null): boolean {
    const r = this.db
      .prepare(
        'INSERT OR IGNORE INTO trigger_seen (key, item, task_id, seen_at) VALUES (?, ?, ?, ?)',
      )
      .run(key, item, taskId, Date.now());
    return r.changes === 1;
  }

  seen(key: string, item: string): boolean {
    return Boolean(
      this.db.prepare('SELECT 1 FROM trigger_seen WHERE key = ? AND item = ?').get(key, item),
    );
  }

  setSeenTask(key: string, item: string, taskId: string): void {
    this.db
      .prepare('UPDATE trigger_seen SET task_id = ? WHERE key = ? AND item = ?')
      .run(taskId, key, item);
  }

  children(id: string): TaskRow[] {
    return this.db
      .prepare('SELECT * FROM tasks WHERE parent_id = ? ORDER BY created_at')
      .all(id)
      .map(rowToTask);
  }

  /** Counts a turn against the task's delegation tree. */
  countTurn(id: string): void {
    this.db.prepare('UPDATE tasks SET turns = turns + 1 WHERE id = ?').run(id);
  }

  /** Turns run so far by every task in a delegation tree. */
  treeTurns(rootId: string): number {
    const r = this.db
      .prepare('SELECT COALESCE(SUM(turns), 0) AS n FROM tasks WHERE root_id = ? OR id = ?')
      .get(rootId, rootId);
    return (r?.n as number) ?? 0;
  }

  getTask(id: string): TaskRow | undefined {
    const r = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
    return r ? rowToTask(r) : undefined;
  }

  listTasks(agentId?: string, limit = 100): TaskRow[] {
    const rows = agentId
      ? this.db
          .prepare('SELECT * FROM tasks WHERE agent_id = ? ORDER BY created_at DESC LIMIT ?')
          .all(agentId, limit)
      : this.db.prepare('SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?').all(limit);
    return rows.map(rowToTask);
  }

  search(q: TaskQuery): TaskRow[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (q.agentId) {
      where.push('agent_id = ?');
      args.push(q.agentId);
    }
    if (q.status) {
      where.push('status = ?');
      args.push(q.status);
    }
    for (const word of (q.text ?? '').split(/\s+/).filter(Boolean).slice(0, 8)) {
      where.push("(title LIKE ? ESCAPE '\\' OR result LIKE ? ESCAPE '\\')");
      const like = `%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      args.push(like, like);
    }
    if (q.since !== undefined) {
      where.push('created_at >= ?');
      args.push(q.since);
    }
    if (q.until !== undefined) {
      where.push('created_at < ?');
      args.push(q.until);
    }
    const limit = Math.min(Math.max(Math.trunc(q.limit ?? 100), 1), 500);
    const offset = Math.max(Math.trunc(q.offset ?? 0), 0);
    return this.db
      .prepare(
        `SELECT * FROM tasks ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...args, limit, offset)
      .map(rowToTask);
  }

  tree(rootId: string): TaskRow[] {
    return this.db
      .prepare('SELECT * FROM tasks WHERE id = ? OR root_id = ? ORDER BY depth, created_at')
      .all(rootId, rootId)
      .map(rowToTask);
  }

  addUsage(id: string, input = 0, output = 0): void {
    this.db
      .prepare(
        'UPDATE tasks SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ? WHERE id = ?',
      )
      .run(input, output, id);
  }

  /** Ids of every task of an agent, whatever its status. */
  taskIdsOfAgent(agentId: string): string[] {
    return this.db
      .prepare('SELECT id FROM tasks WHERE agent_id = ? ORDER BY created_at')
      .all(agentId)
      .map((r) => r.id as string);
  }

  /** Forgets an agent's trigger runs and the items its polls have seen. */
  deleteTriggerState(agentId: string): void {
    const keys = this.db
      .prepare('SELECT key FROM trigger_state WHERE agent_id = ?')
      .all(agentId)
      .map((r) => r.key as string);
    for (const key of keys) this.db.prepare('DELETE FROM trigger_seen WHERE key = ?').run(key);
    this.db.prepare('DELETE FROM trigger_state WHERE agent_id = ?').run(agentId);
  }

  /**
   * Records a turn's use. With `cumulative` totals (a session's running figures), the amount
   * since the session's last report is recorded; totals that went down (a cleared or restarted
   * session) count from zero. Returns what was recorded.
   */
  recordUsage(
    row: { taskId: string; agentId: string; runtime: string; model: string; ts?: number },
    counts: TurnUsage,
    cumulative = false,
  ): TurnUsage {
    let turn = counts;
    if (cumulative) {
      const prev = this.db
        .prepare('SELECT totals FROM usage_snapshot WHERE task_id = ? AND model = ?')
        .get(row.taskId, row.model) as { totals: string } | undefined;
      const last = prev ? (JSON.parse(prev.totals) as TurnUsage) : undefined;
      const grew = last && USAGE_FIELDS.every((f) => counts[f] >= (last[f] ?? 0));
      turn = Object.fromEntries(
        USAGE_FIELDS.map((f) => [f, grew ? counts[f] - (last[f] ?? 0) : counts[f]]),
      ) as unknown as TurnUsage;
      this.db
        .prepare('INSERT OR REPLACE INTO usage_snapshot (task_id, model, totals) VALUES (?, ?, ?)')
        .run(row.taskId, row.model, JSON.stringify(counts));
    }
    if (USAGE_FIELDS.every((f) => turn[f] === 0)) return turn;
    this.db
      .prepare(
        `INSERT INTO turn_usage (ts, task_id, agent_id, runtime, model, input, cached_input, cache_write, output, reasoning, cost_usd)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.ts ?? Date.now(),
        row.taskId,
        row.agentId,
        row.runtime,
        row.model,
        turn.input,
        turn.cachedInput,
        turn.cacheWrite,
        turn.output,
        turn.reasoning,
        turn.costUsd,
      );
    this.addUsage(row.taskId, turn.input, turn.output);
    return turn;
  }

  /** Totals since `since` (ms), grouped by agent, runtime, model or day, largest first. */
  usageSummary(since: number, by: UsageGroup): UsageRow[] {
    return this.db
      .prepare(
        `SELECT ${BY[by]} AS key, COUNT(*) AS turns, SUM(input) AS input, SUM(cached_input) AS cached,
           SUM(cache_write) AS cache_write, SUM(output) AS output, SUM(reasoning) AS reasoning,
           SUM(cost_usd) AS cost
         FROM turn_usage WHERE ts >= ? GROUP BY key ORDER BY ${by === 'day' ? 'key DESC' : 'SUM(input + output) DESC'}`,
      )
      .all(since)
      .map((r) => ({
        key: String(r.key),
        turns: Number(r.turns),
        inputTokens: Number(r.input),
        cachedInputTokens: Number(r.cached),
        cacheWriteTokens: Number(r.cache_write),
        outputTokens: Number(r.output),
        reasoningTokens: Number(r.reasoning),
        costUsd: Number(r.cost),
      }));
  }

  /** Saves a task's audit rows (as read from the VM); rows already saved are kept once. */
  saveAuditRows(taskId: string, rows: Record<string, unknown>[]): void {
    const insert = this.db.prepare(
      'INSERT OR IGNORE INTO audit_rows (task_id, ts, row) VALUES (?, ?, ?)',
    );
    this.db.exec('BEGIN');
    try {
      for (const r of rows)
        insert.run(taskId, typeof r.ts === 'number' ? r.ts : 0, JSON.stringify(r));
      this.db
        .prepare(
          `DELETE FROM audit_rows WHERE task_id = ? AND rowid NOT IN
             (SELECT rowid FROM audit_rows WHERE task_id = ? ORDER BY ts DESC LIMIT ?)`,
        )
        .run(taskId, taskId, AUDIT_SAVED_MAX);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** Saved audit rows of every task since a time (ms), oldest first. */
  auditRowsSince(since: number): Record<string, unknown>[] {
    return (
      this.db
        .prepare('SELECT row FROM audit_rows WHERE ts >= ? ORDER BY ts, rowid')
        .all(since / 1000) as { row: string }[]
    ).map((r) => JSON.parse(r.row) as Record<string, unknown>);
  }

  /** A task's saved audit rows, oldest first. */
  auditRows(taskId: string): Record<string, unknown>[] {
    return (
      this.db
        .prepare('SELECT row FROM audit_rows WHERE task_id = ? ORDER BY ts, rowid')
        .all(taskId) as { row: string }[]
    ).map((r) => JSON.parse(r.row) as Record<string, unknown>);
  }

  /** Deletes tasks (and their events) by id; returns how many went. */
  deleteTasks(ids: string[]): number {
    let n = 0;
    for (const id of ids) {
      // Drop task content with its transcript. Worker receipts retain only ids and digests so
      // delayed dispatches still cannot recreate deleted work.
      this.db
        .prepare(
          'DELETE FROM team_state WHERE key = ? OR substr(key, 1, ?) = ? OR substr(key, 1, ?) = ? OR substr(key, 1, ?) = ?',
        )
        .run(
          `outbound/${id}`,
          `request/${id}/`.length,
          `request/${id}/`,
          `answer/${id}/`.length,
          `answer/${id}/`,
          `effect/${id}/`.length,
          `effect/${id}/`,
        );
      for (const prefix of [`peer/out/${id}`, `peer/budget/${id}`, `peer/shadow/${id}/`])
        this.teamDeletePrefix(prefix);
      this.db
        .prepare(
          "DELETE FROM team_state WHERE key LIKE 'peer/approval/%' AND json_extract(value, '$.task') = ?",
        )
        .run(id);
      this.db.prepare('DELETE FROM audit_rows WHERE task_id = ?').run(id);
      this.db.prepare('DELETE FROM task_steps WHERE task_id = ?').run(id);
      this.db.prepare('DELETE FROM usage_snapshot WHERE task_id = ?').run(id);
      this.db.prepare('DELETE FROM events WHERE task_id = ?').run(id);
      n += Number(this.db.prepare('DELETE FROM tasks WHERE id = ?').run(id).changes);
    }
    return n;
  }

  /** Ids of finished tasks created before `before`, for retention. */
  finishedBefore(before: number): string[] {
    return this.db
      .prepare(
        "SELECT id FROM tasks WHERE created_at < ? AND status IN ('done','failed','cancelled')",
      )
      .all(before)
      .map((r) => r.id as string);
  }

  setStatus(id: string, status: TaskStatus): TaskRow {
    const now = Date.now();
    if (status === 'running') {
      this.db
        .prepare(
          'UPDATE tasks SET status = ?, started_at = COALESCE(started_at, ?), finished_at = NULL WHERE id = ?',
        )
        .run(status, now, id);
    } else if (status === 'queued') {
      this.db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(status, id);
    } else {
      this.db
        .prepare('UPDATE tasks SET status = ?, finished_at = ? WHERE id = ?')
        .run(status, now, id);
    }
    return this.getTask(id)!;
  }

  setResult(id: string, result: string): void {
    const text = result.slice(0, MAX_RESULT_CHARS);
    const links = extractLinks(text);
    this.db
      .prepare('UPDATE tasks SET result = ?, links = ? WHERE id = ?')
      .run(text, JSON.stringify(links), id);
  }

  setResumeId(id: string, resumeId: string): void {
    this.db.prepare('UPDATE tasks SET resume_id = ? WHERE id = ?').run(resumeId, id);
  }

  /** Records the runtime a task runs on, once, when its first turn starts. */
  setRuntime(id: string, runtime: string): void {
    this.db.prepare('UPDATE tasks SET runtime = ? WHERE id = ?').run(runtime, id);
  }

  /** Tasks that were in flight when the daemon stopped; they cannot be resumed mid-turn. */
  interrupted(): TaskRow[] {
    return this.db
      .prepare("SELECT * FROM tasks WHERE status IN ('running', 'queued')")
      .all()
      .map(rowToTask);
  }

  appendEvent(taskId: string, event: RuntimeEvent): number {
    const ts = Date.now();
    const { seq } = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM events WHERE task_id = ?')
      .get(taskId) as { seq: number };
    this.db
      .prepare('INSERT INTO events (task_id, seq, ts, type, payload) VALUES (?, ?, ?, ?, ?)')
      .run(taskId, seq, ts, event.type, JSON.stringify(event));
    if (seq > MAX_EVENTS_PER_TASK) {
      this.db
        .prepare('DELETE FROM events WHERE task_id = ? AND seq <= ?')
        .run(taskId, seq - MAX_EVENTS_PER_TASK);
    }
    return seq;
  }

  /**
   * Events after `afterSeq`, oldest first. A non-negative `limit` returns one bounded page (at
   * most `limit` events and EVENTS_PAGE_CHARS of payload, so a page always fits a client
   * frame); the caller pages until a call returns nothing.
   */
  events(taskId: string, afterSeq = 0, limit = -1): StoredEvent[] {
    const rows = this.db
      .prepare(
        'SELECT seq, ts, payload FROM events WHERE task_id = ? AND seq > ? ORDER BY seq LIMIT ?',
      )
      .all(taskId, afterSeq, limit);
    const page: StoredEvent[] = [];
    let chars = 0;
    for (const r of rows) {
      chars += (r.payload as string).length;
      if (limit >= 0 && page.length && chars > EVENTS_PAGE_CHARS) break;
      page.push({
        seq: r.seq as number,
        ts: r.ts as number,
        event: JSON.parse(r.payload as string) as RuntimeEvent,
      });
    }
    return page;
  }
}
