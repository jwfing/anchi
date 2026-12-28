import { delegateRefSchema } from '@anchi/protocol';
import {
  idSchema,
  PULL_REQUEST_REF,
  REPOSITORY,
  type ResolvedAgent,
  resultSpecSchema,
  runtimeSchema,
  SERVICE_CONNECTORS,
  stepAccessSchema,
} from '@anchi/core';
import type { AgentSummary, TaskRow } from '@anchi/protocol';
import { z } from 'zod';
import { PLACES } from './sandbox-settings.ts';
import type { TaskStep } from './workflows.ts';

/** What a tool call knows about its caller; established by the daemon, never by the cell. */
export interface ToolContext {
  task: TaskRow;
  agent: ResolvedAgent & { step?: TaskStep };
  requestKey?: string;
  signal?: AbortSignal;
}

const spawnArgs = {
  role: idSchema,
  task: z
    .string()
    .min(1)
    .max(20_000)
    .describe('What to do, with all context it needs: it sees nothing of your conversation.'),
  repository: z
    .string()
    .regex(REPOSITORY, 'owner/repo')
    .optional()
    .describe('owner/repo the work is in; decides which rules of the role apply.'),
  pull_request: z
    .string()
    .regex(PULL_REQUEST_REF, 'owner/repo#number')
    .optional()
    .describe('owner/repo#number the work is on; needed to comment on it.'),
  runtime: runtimeSchema.optional().describe("One of the role's runtimes; the first by default."),
  access: stepAccessSchema
    .optional()
    .describe(
      "Less than the role's access, by connector: read, comment, ask or write. Give only what " +
        "the task needs; by default the role's whole access.",
    ),
  keep_files: z
    .boolean()
    .optional()
    .describe(
      'Save its files and conversation when its sandbox ends. Only for work that exists nowhere ' +
        'else and goes on later; not needed for what is pushed or handed in.',
    ),
  place: z
    .enum(PLACES)
    .optional()
    .describe(
      'Where its sandbox runs: `local` on the computer of the user, `remote` on a machine of its ' +
        "own. By default the role's `place`; only one of its `places`.",
    ),
  result: resultSpecSchema
    .optional()
    .describe(
      'Fields it must hand in, by name: text, number, boolean, commit, pull-request, or a list ' +
        'of allowed words. They come back as `output`.',
    ),
};
const spawnRequest = z.strictObject(spawnArgs);
export type SpawnRequest = z.infer<typeof spawnRequest>;

/** Services the tools use, provided by the hub. */
export interface ToolHost {
  agents(): AgentSummary[];
  delegate(
    parent: TaskRow,
    parentAgent: ResolvedAgent,
    target: string,
    text: string,
    requestKey?: string,
  ): TaskRow;
  spawn(parent: TaskRow, agent: ResolvedAgent, request: SpawnRequest, requestKey?: string): TaskRow;
  roles(agent: ResolvedAgent): Record<string, unknown>[];
  /** What the task handed in: null when nothing yet, undefined when nothing was asked for. */
  output(taskId: string): Record<string, unknown> | null | undefined;
  sendTask(taskId: string, text: string, requestKey?: string): TaskRow;
  getTask(taskId: string): TaskRow;
  children(taskId: string): TaskRow[];
  wait(taskId: string): Promise<TaskRow>;
  /**
   * `taskId`'s turn is waiting for a task it delegated until the returned function is called;
   * its cell does not count as busy meanwhile.
   */
  blocked(taskId: string): () => void;
  policyApproval(task: TaskRow, connector: string, id: string): Promise<void>;
  submitResult(taskId: string, result: unknown): { ok: true };
}

/** The MCP server reports a connector write waiting for approval; not a tool the model sees. */
export const APPROVAL_PENDING = 'anchi.approval_pending';
const SERVICE = new Set<string>(SERVICE_CONNECTORS);

/** Longest a tool call waits for a delegated task; below the 60-minute turn timeout. */
export const MAX_WAIT_MINUTES = 55;

const taskId = z.string().regex(/^t-[0-9a-f]{10}$/, 'a task id such as t-0123456789');
const waitArgs = {
  wait: z
    .boolean()
    .default(true)
    .describe('Wait for the delegated turn to finish and return its result (default true).'),
  timeout_minutes: z
    .number()
    .int()
    .min(1)
    .max(MAX_WAIT_MINUTES)
    .default(30)
    .describe(
      'How long to wait; afterwards the task keeps running and its status says how it ends.',
    ),
};

function summary(host: ToolHost, t: TaskRow) {
  const output = host.output(t.id);
  return {
    task: t.id,
    agent: t.agentId,
    status: t.status,
    result: t.result,
    links: t.links,
    ...(output === undefined ? {} : { output }),
  };
}

/** The task, if it was delegated by `ctx.task`; tools never reach other tasks. */
function ownChild(ctx: ToolContext, host: ToolHost, id: string): TaskRow {
  const t = host.getTask(id);
  if (t.parentId !== ctx.task.id) throw new Error(`${id} was not delegated by this task`);
  return t;
}

async function waitFor(
  host: ToolHost,
  waiter: TaskRow,
  t: TaskRow,
  wait: boolean,
  minutes: number,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  if (!wait) return { ...summary(host, t), note: 'started; use anchi_task_status to follow it' };
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((r) => (timer = setTimeout(() => r(null), minutes * 60_000)));
  // The waiting turn holds its cell but does no work: the delegated task may take its place.
  const release = host.blocked(waiter.id);
  let abort: (() => void) | undefined;
  const interrupted = new Promise<never>((_, reject) => {
    if (signal) {
      abort = () => reject(new Error('coordinator stopped'));
      signal.addEventListener('abort', abort, { once: true });
    }
  });
  let done: TaskRow | null;
  try {
    done = await Promise.race([host.wait(t.id), timeout, interrupted]);
  } finally {
    release();
    clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
  }
  if (done) return summary(host, done);
  return {
    ...summary(host, host.getTask(t.id)),
    note: 'still running; use anchi_task_status later',
  };
}

const conducts = (agent: ResolvedAgent) => agent.roles.length > 0;
const delegates = (agent: ResolvedAgent) => agent.delegates.length > 0;
const leads = (agent: ResolvedAgent) => delegates(agent) || conducts(agent);

export interface AnchiTool<A extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  args: A;
  /** Whether this agent is offered the tool at all. */
  available(agent: ToolContext['agent']): boolean;
  run(ctx: ToolContext, args: z.infer<A>, host: ToolHost): Promise<Record<string, unknown>>;
}

/**
 * Tool names start with `anchi_` so they never collide with a runtime's own tools (Codex has a
 * built-in `list_agents`). The tool list the in-cell MCP server asks for first is not a tool.
 */
export const LIST_TOOLS = 'anchi.tools';

function tool<A extends z.ZodType>(t: AnchiTool<A>): AnchiTool {
  return t as unknown as AnchiTool;
}

export const BASE_TOOLS: AnchiTool[] = [
  tool({
    name: 'anchi_whoami',
    description: 'Your agent id and the id of the task you are working on.',
    args: z.strictObject({}),
    available: () => true,
    run: async ({ task, agent }) => ({ agent: agent.id, task: task.id }),
  }),
  tool({
    name: 'anchi_list_agents',
    description:
      'The agents you may delegate tasks to, with their descriptions and connectors. Empty if you may not delegate.',
    args: z.strictObject({}),
    available: () => true,
    run: async ({ agent }, _args, host) => ({
      agents: host
        .agents()
        .filter((a) => agent.delegates.includes(a.id))
        .map((a) => ({
          id: a.id,
          name: a.name,
          description: a.description ?? '',
          connectors: a.connectors,
          status: a.status,
        })),
    }),
  }),
];

export const WORKFLOW_TOOLS: AnchiTool[] = [
  tool({
    name: 'anchi_submit_result',
    description:
      'Hand in the result of this task, with the fields your request names. Call it once ' +
      'the work is done; calling it again replaces the result.',
    args: z.strictObject({ result: z.record(z.string().max(40), z.unknown()) }),
    available: (agent) => agent.step !== undefined,
    run: async ({ task }, { result }, host) => host.submitResult(task.id, result),
  }),
];

export const DELEGATION_TOOLS: AnchiTool[] = [
  tool({
    name: 'anchi_delegate_task',
    description:
      'Give another agent a task (one of anchi_list_agents). It runs in its own cell with its own ' +
      'connectors. By default waits for its turn to finish and returns the result and links.',
    args: z.strictObject({
      agent: delegateRefSchema,
      task: z
        .string()
        .min(1)
        .max(20_000)
        .describe('What the agent should do, with all context it needs.'),
      ...waitArgs,
    }),
    available: delegates,
    run: async (ctx, a, host) =>
      waitFor(
        host,
        ctx.task,
        host.delegate(ctx.task, ctx.agent, a.agent, a.task, ctx.requestKey),
        a.wait,
        a.timeout_minutes,
        ctx.signal,
      ),
  }),
  tool({
    name: 'anchi_task_status',
    description: 'Status, result and links of a task you delegated or a task agent you made.',
    args: z.strictObject({ task: taskId }),
    available: leads,
    run: async (ctx, a, host) => summary(host, ownChild(ctx, host, a.task)),
  }),
  tool({
    name: 'anchi_send_to_task',
    description:
      'Send a follow-up message to a task you delegated or a task agent you made, continuing its conversation.',
    args: z.strictObject({ task: taskId, message: z.string().min(1).max(20_000), ...waitArgs }),
    available: leads,
    run: async (ctx, a, host) => {
      ownChild(ctx, host, a.task);
      return waitFor(
        host,
        ctx.task,
        host.sendTask(a.task, a.message, ctx.requestKey),
        a.wait,
        a.timeout_minutes,
        ctx.signal,
      );
    },
  }),
  tool({
    name: 'anchi_list_tasks',
    description:
      'The tasks you delegated and the task agents you made from this task, with their status.',
    args: z.strictObject({}),
    available: leads,
    run: async (ctx, _a, host) => ({
      tasks: host.children(ctx.task.id).map((t) => summary(host, t)),
    }),
  }),
];

export const ROLE_TOOLS: AnchiTool[] = [
  tool({
    name: 'anchi_list_roles',
    description:
      'The roles you may make task agents from: what each is for, its runtimes, the most access ' +
      'it may have, and where it runs by default (`place`) or can run (`places`).',
    args: z.strictObject({}),
    available: conducts,
    run: async ({ agent }, _args, host) => ({ roles: host.roles(agent) }),
  }),
  tool({
    name: 'anchi_spawn',
    description:
      'Make a task agent from a role (one of anchi_list_roles) for one part of the work. It runs ' +
      'in a sandbox of its own that is removed afterwards. By default waits for its turn to ' +
      'finish and returns the result. Go on in the same task agent with anchi_send_to_task: ' +
      'about ten minutes after its last turn its sandbox is deleted, and it then starts again ' +
      'with only its first request and last answer. Have it push or hand in all that matters.',
    args: z.strictObject({ ...spawnArgs, ...waitArgs }),
    available: conducts,
    run: async (ctx, { wait, timeout_minutes, ...request }, host) =>
      waitFor(
        host,
        ctx.task,
        host.spawn(ctx.task, ctx.agent, request, ctx.requestKey),
        wait,
        timeout_minutes,
        ctx.signal,
      ),
  }),
];

/** Validates and runs Anchi tool calls from cells. */
export class ToolDispatcher {
  private tools = new Map<string, AnchiTool>();

  constructor(
    private host: ToolHost,
    tools: AnchiTool[] = [...BASE_TOOLS, ...DELEGATION_TOOLS, ...ROLE_TOOLS, ...WORKFLOW_TOOLS],
  ) {
    for (const t of tools) this.add(t);
  }

  add(t: AnchiTool): void {
    if (this.tools.has(t.name)) throw new Error(`duplicate tool ${t.name}`);
    this.tools.set(t.name, t);
  }

  /** Tools offered to an agent, as MCP tool definitions. */
  list(agent: ToolContext['agent']): { name: string; description: string; inputSchema: unknown }[] {
    return [...this.tools.values()]
      .filter((t) => t.available(agent))
      .map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: z.toJSONSchema(t.args),
      }));
  }

  async call(ctx: ToolContext, name: string, args: Record<string, unknown>) {
    if (name === LIST_TOOLS) return { tools: this.list(ctx.agent) };
    if (name === APPROVAL_PENDING) {
      const connector = String(args.connector ?? '');
      const id = String(args.approval_id ?? '');
      if (!SERVICE.has(connector) || !(ctx.agent.connectors as string[]).includes(connector)) {
        throw new Error('not a connector of this agent');
      }
      if (!/^[0-9a-f]{32}$/.test(id)) throw new Error('invalid approval id');
      await this.host.policyApproval(ctx.task, connector, id);
      return {};
    }
    const t = this.tools.get(name);
    // An unavailable tool is reported like an unknown one.
    if (!t || !t.available(ctx.agent)) throw new Error(`unknown tool ${name}`);
    const parsed = t.args.safeParse(args);
    if (!parsed.success) {
      throw new Error(`invalid arguments: ${z.prettifyError(parsed.error).slice(0, 500)}`);
    }
    return t.run(ctx, parsed.data, this.host);
  }
}
