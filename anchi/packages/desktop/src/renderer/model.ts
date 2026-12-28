import type {
  AgentSummary,
  Approval,
  BuilderProposal,
  RuntimeEvent,
  SetupStatus,
  StoredEvent,
  TaskRow,
} from '@anchi/protocol';

/** Everything the window shows that comes from the daemon. */
export interface Model {
  agents: AgentSummary[];
  tasks: Record<string, TaskRow>;
  /** Stored events per task, ascending by seq, for tasks whose transcript was loaded. */
  events: Record<string, StoredEvent[]>;
  approvals: Approval[];
  /** Builder proposals waiting for a decision, by the agent they create or change. */
  proposals: Record<string, BuilderProposal>;
  /** The machine's setup status as last read: whether its vault is locked, what is connected. */
  setup?: SetupStatus;
}

export const EMPTY_MODEL: Model = {
  agents: [],
  tasks: {},
  events: {},
  approvals: [],
  proposals: {},
};

export type Fleet = Record<string, Model>;
export type FleetAction =
  { type: 'machine'; server: string; action: Action } | { type: 'retain'; servers: string[] };

/** Daemon-local ids may repeat on another machine, including task and approval ids. */
export function reduceFleet(fleet: Fleet, action: FleetAction): Fleet {
  if (action.type === 'retain') {
    return Object.fromEntries(
      Object.entries(fleet).filter(([name]) => action.servers.includes(name)),
    );
  }
  return { ...fleet, [action.server]: reduce(fleet[action.server] ?? EMPTY_MODEL, action.action) };
}

export type Action =
  | { type: 'agents'; agents: AgentSummary[] }
  | { type: 'tasks'; tasks: TaskRow[]; replace?: boolean }
  | { type: 'events'; taskId: string; events: StoredEvent[] }
  | { type: 'event'; taskId: string; seq?: number; event: RuntimeEvent; ts: number }
  | { type: 'approvals'; approvals: Approval[] }
  | { type: 'proposal'; proposal: BuilderProposal }
  | { type: 'proposalDone'; proposalId: string }
  | { type: 'setup'; status: SetupStatus };

/** Adds events after the last one known; repeats and out-of-order pages are dropped. */
function append(known: StoredEvent[] | undefined, more: StoredEvent[]): StoredEvent[] {
  const list = known ? [...known] : [];
  let last = list.at(-1)?.seq ?? 0;
  for (const e of more) {
    if (e.seq > last) {
      list.push(e);
      last = e.seq;
    }
  }
  return list;
}

export function reduce(model: Model, action: Action): Model {
  switch (action.type) {
    case 'agents':
      return { ...model, agents: action.agents };
    case 'tasks': {
      const tasks = action.replace ? {} : { ...model.tasks };
      for (const t of action.tasks) tasks[t.id] = t;
      return { ...model, tasks };
    }
    case 'events':
      return {
        ...model,
        events: {
          ...model.events,
          [action.taskId]: append(model.events[action.taskId], action.events),
        },
      };
    case 'event': {
      // Streaming deltas carry no seq and are not stored; only transcripts already loaded grow
      // (one not loaded yet is read in full when it is opened).
      const known = model.events[action.taskId];
      if (action.seq === undefined || !known) return model;
      const stored = { seq: action.seq, ts: action.ts, event: action.event };
      return { ...model, events: { ...model.events, [action.taskId]: append(known, [stored]) } };
    }
    case 'approvals':
      return { ...model, approvals: action.approvals };
    case 'proposal':
      return {
        ...model,
        proposals: { ...model.proposals, [action.proposal.agentId]: action.proposal },
      };
    case 'setup':
      return { ...model, setup: action.status };
    case 'proposalDone': {
      const proposals = Object.fromEntries(
        Object.entries(model.proposals).filter(([, p]) => p.id !== action.proposalId),
      );
      return { ...model, proposals };
    }
  }
}

/** An agent's tasks, oldest first, as a conversation reads. */
export function agentTasks(model: Model, agentId: string): TaskRow[] {
  return Object.values(model.tasks)
    .filter((t) => t.agentId === agentId)
    .sort((a, b) => a.createdAt - b.createdAt);
}

const isRemote = (agent: AgentSummary, task: string) => !!agent.remoteTasks?.includes(task);

const keptText = (remote: boolean) =>
  remote ? 'Still billed: sandbox not removed' : 'Sandbox not removed';

/** What the sidebar says an agent is doing. */
export function agentActivity(
  model: Model,
  agent: AgentSummary,
): { tone: 'working' | 'approval' | 'idle' | 'queued' | 'error'; text: string } {
  if (agent.error) return { tone: 'error', text: `Needs attention: ${agent.error}` };
  if (agent.kept?.length)
    return {
      tone: 'error',
      text: keptText(agent.kept.some((id) => isRemote(agent, id))),
    };
  const waiting = model.approvals.filter((a) => a.agent === agent.id).length;
  if (waiting) return { tone: 'approval', text: `Waiting for your approval (${waiting})` };
  if (agent.running) return { tone: 'working', text: `${agent.running} running` };
  if (agent.queued) return { tone: 'queued', text: `${agent.queued} queued` };
  const last = agentTasks(model, agent.id).at(-1);
  if (last?.status === 'failed') return { tone: 'error', text: `Failed: ${last.title}` };
  // The team list shows it as a quote, which already says it is the latest message.
  if (last) return { tone: 'idle', text: last.title };
  return { tone: 'idle', text: agent.description ?? 'No tasks yet' };
}

export interface TaskLine {
  agent: AgentSummary;
  task: TaskRow;
  tone: 'working' | 'approval' | 'queued' | 'error';
  text: string;
}

/**
 * The task agents a conductor or a workflow has at work, those that need the user first. One
 * whose sandbox could not be removed stays listed: a remote one costs money until it is gone.
 */
export function taskLines(model: Model, remote: boolean): TaskLine[] {
  const rank = { error: 0, approval: 1, working: 2, queued: 2 };
  return model.agents
    .filter((a) => a.role && !a.peer)
    .flatMap((agent) =>
      agentTasks(model, agent.id).flatMap((task): TaskLine[] => {
        if (isRemote(agent, task.id) !== remote) return [];
        const root = model.tasks[task.rootId];
        const job = task.parentId && root ? `@${root.agentId}: ${root.title}` : task.title;
        const line = (tone: TaskLine['tone'], text: string) => [{ agent, task, tone, text }];
        if (agent.kept?.includes(task.id)) return line('error', `${keptText(remote)} · ${job}`);
        if (model.approvals.some((a) => a.task === task.id))
          return line('approval', `Waiting for your approval · ${job}`);
        if (task.status === 'running') return line('working', job);
        if (task.status === 'queued') return line('queued', `Queued · ${job}`);
        return [];
      }),
    )
    .sort((a, b) => rank[a.tone] - rank[b.tone] || a.task.createdAt - b.task.createdAt);
}

/** A task with those it handed work to, below it: the conductor's first, each before its own. */
export function taskFamily(model: Model, task: TaskRow): { task: TaskRow; depth: number }[] {
  const all = Object.values(model.tasks)
    .filter((t) => t.rootId === task.rootId)
    .sort((a, b) => a.createdAt - b.createdAt);
  const walk = (parent: TaskRow, depth: number): { task: TaskRow; depth: number }[] => [
    { task: parent, depth },
    ...all
      .filter((t) => t.parentId === parent.id && t.id !== parent.id)
      .flatMap((t) => walk(t, depth + 1)),
  ];
  // Older tasks may not be loaded, or belong to another machine: then what is known hangs together.
  const root = all.find((t) => t.id === task.rootId) ?? task;
  return walk(root, 0);
}

/** Whether an agent has work under way: a turn running or queued, or a write that waits for you. */
export function agentActive(model: Model, agent: AgentSummary): boolean {
  return (
    agent.running > 0 ||
    agent.queued > 0 ||
    model.approvals.some((a) => a.agent === agent.id) ||
    // Another machine's agent reports no counts; the tasks it was given from here say it.
    agentTasks(model, agent.id).some((t) => t.status === 'running' || t.status === 'queued')
  );
}
