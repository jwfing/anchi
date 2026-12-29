import { sanitizeLine } from '@anchi/core/sanitize';
import type { AgentSummary, Notifications } from '@anchi/protocol';
import {
  createContext,
  type Dispatch,
  useCallback,
  useContext,
  useEffect,
  useReducer,
  useRef,
  useState,
} from 'react';
import type { ReleaseUpdate, ServerState } from '../shared.ts';
import { allEvents, call, type Call, message } from './api.ts';
import {
  type Action,
  agentActivity,
  taskLines,
  type TaskLine,
  EMPTY_MODEL,
  type Model,
  reduce,
} from './model.ts';
import { Avatar, Icon } from './ui.tsx';
import { useDesktopUpdate } from './updates.tsx';
import { AgentView } from './views/Agent.tsx';
import { DeleteAgentDialog } from './views/DeleteAgent.tsx';
import { attention, attentionCount, NeedsYouView } from './views/NeedsYou.tsx';
import { BuilderView } from './views/Builder.tsx';
import { type SettingsSection, SettingsView } from './views/Settings.tsx';
import { StartingView } from './views/Starting.tsx';
import { onboarded, setOnboarded, WelcomeView } from './views/Welcome.tsx';
import { welcomeStep } from '@anchi/core/welcome';
import { UsageView } from './views/Usage.tsx';
import { onVaultUnlocked, roomDown, vaultLocked, onHost } from './vault.tsx';

export const BUILDER = 'builder';

export type View =
  | { kind: 'agent'; agentId: string; taskId?: string }
  | { kind: 'builder' }
  | { kind: 'inbox' }
  | { kind: 'usage' }
  | { kind: 'settings'; section?: SettingsSection; role?: string }
  | { kind: 'welcome' };

export interface AppContext {
  model: Model;
  dispatch: Dispatch<Action>;
  server: ServerState;
  call: Call;
  /** Loads a task's whole transcript once; later events arrive as notifications. */
  loadEvents(taskId: string): void;
  /** Runs a daemon action, showing its error instead of throwing. */
  act<T>(fn: () => Promise<T>, done?: string): Promise<T | undefined>;
  setView(view: View): void;
  deleteAgent(agentId: string): void;
}

/** Exported for tests, which give a view its own context. */
export const Ctx = createContext<AppContext | null>(null);

export function useApp(): AppContext {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useApp outside the app');
  return ctx;
}

export function App() {
  const [model, dispatch] = useReducer(reduce, EMPTY_MODEL);
  const [server, setServer] = useState<ServerState>({ status: 'connecting' });
  const [view, setView] = useState<View>({ kind: 'builder' });
  const [flash, setFlash] = useState<{ text: string; error: boolean } | null>(null);
  const say = useCallback((text: string, error = false) => {
    setFlash({ text, error });
    setTimeout(() => setFlash((f) => (f?.text === text ? null : f)), error ? 8000 : 3000);
  }, []);
  const act = useCallback(
    async <T,>(fn: () => Promise<T>, done?: string): Promise<T | undefined> => {
      try {
        const result = await fn();
        if (done) say(done);
        return result;
      } catch (err) {
        say(message(err), true);
        return undefined;
      }
    },
    [say],
  );
  useEffect(() => {
    let notified = false;
    const off = window.anchi.onServer((state) => {
      notified = true;
      setServer(state);
    });
    void window.anchi.server().then((state) => {
      if (!notified) setServer(state);
    });
    return off;
  }, []);
  const [update, postpone] = useDesktopUpdate();
  const waiting = attentionCount(attention(model, server, update));
  return (
    // The connection's state, for checks of a packaged app: it is there in every view, the guide
    // included, which leaves the sidebar out.
    <div className="app" data-local={server.status}>
      <ModelSync server={server} dispatch={dispatch} say={say} />
      <div className="notifications">
        {flash && (
          <div className={flash.error ? 'flash flash-error' : 'flash'} role="status">
            {sanitizeLine(flash.text)}
          </div>
        )}
      </div>
      <div className="body">
        {view.kind !== 'welcome' && (
          <Sidebar model={model} server={server} view={view} waiting={waiting} setView={setView} />
        )}
        <MainView
          key={server.status}
          server={server}
          model={model}
          update={update}
          onPostpone={postpone}
          dispatch={dispatch}
          act={act}
          view={view}
          setView={setView}
        />
      </div>
    </div>
  );
}

/** Keeps the model as the daemon says, for as long as it is connected. */
function ModelSync({
  server,
  dispatch,
  say,
}: {
  server: ServerState;
  dispatch: Dispatch<Action>;
  say(text: string, error?: boolean): void;
}) {
  useEffect(() => {
    if (server.status !== 'connected') return;
    let current = true;
    const send = (action: Action) => {
      if (current) dispatch(action);
    };
    const fail = (err: unknown) => {
      if (current) say(message(err), true);
    };
    const tasks = () =>
      call('tasks.list', { limit: 500 }).then((tasks) =>
        send({ type: 'tasks', tasks, replace: true }),
      );
    const off = window.anchi.onNotify((name, params) => {
      switch (name as keyof Notifications) {
        case 'event': {
          const e = params as Notifications['event'];
          send({ type: 'event', taskId: e.taskId, seq: e.seq, event: e.event, ts: Date.now() });
          break;
        }
        case 'tasks':
          send({ type: 'tasks', tasks: [(params as Notifications['tasks']).task] });
          break;
        case 'agents':
          send({ type: 'agents', agents: (params as Notifications['agents']).agents });
          break;
        case 'approvals':
          send({ type: 'approvals', approvals: (params as Notifications['approvals']).approvals });
          break;
        case 'proposal':
          send({ type: 'proposal', proposal: (params as Notifications['proposal']).proposal });
          break;
        case 'tasksDeleted':
          void tasks().catch(fail);
          break;
        case 'oauth': {
          const o = params as Notifications['oauth'];
          say(`${o.id} ${o.ok ? 'connected' : (o.error ?? 'sign-in failed')}`, !o.ok);
          break;
        }
      }
    });
    // Whether the vault is locked decides what the sidebar and the inbox say; an older daemon
    // or one still being prepared may not answer, which is not an error to show.
    const setup = () =>
      void call('setup.status')
        .then((status) => send({ type: 'setup', status }))
        .catch(() => undefined);
    // Docker or instabox can end the user's login while nobody looks at the settings.
    const places = () =>
      void call('sandboxes.status')
        .then((found) => send({ type: 'places', places: found }))
        .catch(() => undefined);
    setup();
    places();
    const timer = setInterval(() => {
      setup();
      places();
    }, 60_000);
    const offVault = onVaultUnlocked(setup);
    void Promise.all([
      call('agents.list').then((agents) => send({ type: 'agents', agents })),
      tasks(),
      call('approvals.list').then((approvals) => send({ type: 'approvals', approvals })),
    ]).catch(fail);
    return () => {
      current = false;
      off();
      offVault();
      clearInterval(timer);
    };
  }, [server.status, dispatch, say]);
  return null;
}

/**
 * The one navigation column: what waits for the user, the agents, then usage and settings. It
 * stays in every view, so an agent is always one click away.
 */
export function Sidebar({
  model,
  server,
  view,
  waiting,
  setView,
}: {
  model: Model;
  server: ServerState;
  view: View;
  /** Held writes and notices. */
  waiting: number;
  setView(view: View): void;
}) {
  return (
    <nav className="sidebar" aria-label="Main">
      <SideButton
        label="Needs you"
        icon="inbox"
        badge={waiting}
        active={view.kind === 'inbox'}
        onClick={() => setView({ kind: 'inbox' })}
      />
      <SideButton
        label="New agent"
        icon="plus"
        active={view.kind === 'builder'}
        onClick={() => setView({ kind: 'builder' })}
      />
      <div className="sidebar-team">
        <TeamList model={model} server={server} view={view} setView={setView} />
      </div>
      <Protection model={model} server={server} setView={setView} />
      <div className="sidebar-foot">
        <SideButton
          label="Usage"
          icon="chart"
          active={view.kind === 'usage'}
          onClick={() => setView({ kind: 'usage' })}
        />
        <SideButton
          label="Settings"
          icon="gear"
          active={view.kind === 'settings'}
          onClick={() => setView({ kind: 'settings' })}
        />
      </div>
    </nav>
  );
}

/**
 * What protects the agents, in a line: the background service, its vault and the parts that seal
 * tasks. What stops agents from working sends the user to the inbox, where it is seen to.
 */
function Protection({
  model: { setup, agents },
  server,
  setView,
}: {
  model: Model;
  server: ServerState;
  setView(view: View): void;
}) {
  const connected = server.status === 'connected';
  const down = connected && setup && roomDown(setup);
  const locked = connected && setup && !down && vaultLocked(setup);
  const own = agents.filter((a) => a.id !== BUILDER && !a.role).length;
  const [title, detail] = down
    ? [onHost(setup) ? 'Services stopped' : 'Secure room stopped', 'Agents cannot start tasks']
    : locked
      ? ['Vault locked', 'Agents cannot use your accounts']
      : connected
        ? ['Protected', `This computer · ${own} ${own === 1 ? 'agent' : 'agents'}`]
        : server.status === 'connecting'
          ? ['Starting', 'The background service is starting']
          : ['Not connected', 'The background service does not answer'];
  const problem = !!down || !!locked || server.status === 'error';
  return (
    <button
      type="button"
      className={`protection ${connected && !problem ? '' : 'protection-warn'}`}
      title={detail}
      aria-label={`${title}. ${detail}. ${problem ? 'Open Needs you' : 'Open security settings'}`}
      onClick={() =>
        setView(problem ? { kind: 'inbox' } : { kind: 'settings', section: 'security' })
      }
    >
      <span className="row gap-s">
        <span className={`dot dot-${problem ? 'error' : server.status}`} />
        <span className="strong">{title}</span>
      </span>
      <span className="small muted ellipsis">{detail}</span>
    </button>
  );
}

export function TeamList({
  model,
  server,
  view,
  setView,
  showAll = false,
}: {
  model: Model;
  server: ServerState;
  view: View;
  setView(view: View): void;
  /** Starts with the roles at rest listed too. */
  showAll?: boolean;
}) {
  // The user's agents are always there. Roles are listed by the tasks they have under way; those
  // at rest are one click away.
  const [all, setAll] = useState(showAll);
  const online = server.status === 'connected';
  const known = model.agents.filter((a) => a.id !== BUILDER);
  const local = online ? taskLines(model, false) : [];
  const remote = online ? taskLines(model, true) : [];
  const working = new Set([...local, ...remote].map((line) => line.agent.id));
  const isOpen = (agent: AgentSummary) => view.kind === 'agent' && view.agentId === agent.id;
  const agents = known.filter((a) => all || !a.role || (isOpen(a) && !working.has(a.id)));
  const listed = new Set([...agents.map((a) => a.id), ...working]).size;
  const proposals = Object.keys(model.proposals).length;
  return (
    <>
      <div className="section-label row gap-s">
        <span className="grow">
          {all ? 'ALL AGENTS' : 'AGENTS'} · {agents.length}
        </span>
        {(all || known.length > listed) && (
          <button type="button" className="link small" onClick={() => setAll(!all)}>
            {all ? 'Show less' : `Show all (${known.length})`}
          </button>
        )}
      </div>
      {!!proposals && (
        <button className="btn btn-small" onClick={() => setView({ kind: 'builder' })}>
          Proposals ({proposals})
        </button>
      )}
      {agents.map((agent) => {
        const activity = agentActivity(model, agent);
        const tone = online ? activity.tone : 'idle';
        const preview = online ? sanitizeLine(activity.text) : 'Offline · last known state';
        const active = isOpen(agent);
        return (
          <button
            type="button"
            key={agent.id}
            className={`agent-row ${active ? 'selected' : ''}`}
            aria-current={active}
            aria-label={`@${agent.id}`}
            onClick={() => setView({ kind: 'agent', agentId: agent.id })}
          >
            <span className={`avatar-wrap ${tone === 'working' ? 'avatar-working' : ''}`}>
              <Avatar id={agent.id} />
              {tone !== 'working' && <span className={`presence presence-${tone}`} />}
            </span>
            <span className="col grow min0">
              <span className="strong ellipsis">{agentLabel(agent)}</span>
              <span className={`small agent-preview ellipsis tone-${tone}`} title={preview}>
                {preview}
              </span>
            </span>
          </button>
        );
      })}
      {!agents.length && !working.size && (
        <p className="small muted pad">
          {online ? 'No agents yet.' : 'Agents appear when the background service runs.'}
        </p>
      )}
      {[
        { title: 'LOCAL TASKS', lines: local },
        { title: 'CLOUD TASKS', lines: remote },
      ].map(
        ({ title, lines }) =>
          lines.length > 0 && (
            <div key={title} role="group" aria-label={title}>
              <div className="section-label">
                {title} · {lines.length}
              </div>
              {lines.map((line) => (
                <TaskButton
                  key={line.task.id}
                  line={line}
                  open={view.kind === 'agent' && view.taskId === line.task.id}
                  onOpen={() =>
                    setView({ kind: 'agent', agentId: line.agent.id, taskId: line.task.id })
                  }
                />
              ))}
            </div>
          ),
      )}
    </>
  );
}

function TaskButton({ line, open, onOpen }: { line: TaskLine; open: boolean; onOpen(): void }) {
  const text = sanitizeLine(line.text);
  return (
    <button
      type="button"
      className={`agent-row ${open ? 'selected' : ''}`}
      aria-current={open}
      aria-label={`@${line.agent.id}, task ${line.task.id}`}
      onClick={onOpen}
    >
      <span className={`avatar-wrap ${line.tone === 'working' ? 'avatar-working' : ''}`}>
        <Avatar id={line.agent.id} />
        {line.tone !== 'working' && <span className={`presence presence-${line.tone}`} />}
      </span>
      <span className="col grow min0">
        <span className="strong ellipsis">{agentLabel(line.agent)}</span>
        <span className={`small agent-preview ellipsis tone-${line.tone}`} title={text}>
          {text}
        </span>
      </span>
    </button>
  );
}

/** What an agent is called: its name when it has one of its own, else its id. */
export function agentLabel(agent: AgentSummary): string {
  const name = sanitizeLine(agent.name ?? '').trim();
  return name && name !== agent.id ? name : `@${sanitizeLine(agent.id)}`;
}

function MainView({
  server,
  model,
  update,
  onPostpone,
  dispatch,
  act,
  view,
  setView,
}: {
  server: ServerState;
  model: Model;
  update: ReleaseUpdate | null;
  onPostpone: () => void;
  dispatch: Dispatch<Action>;
  act: AppContext['act'];
  view: View;
  setView(view: View): void;
}) {
  const [deleting, setDeleting] = useState<string>();
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const navigate = useCallback(
    (next: View) => {
      if (active.current) setView(next);
    },
    [setView],
  );
  const loading = useRef(new Set<string>());
  const loadEvents = useCallback(
    (taskId: string) => {
      if (loading.current.has(taskId) || server.status !== 'connected') return;
      loading.current.add(taskId);
      void allEvents(call, taskId)
        .then((events) => {
          if (active.current) dispatch({ type: 'events', taskId, events });
        })
        .catch(() => loading.current.delete(taskId));
    },
    [dispatch, server.status],
  );
  useEffect(() => {
    if (onboarded() || server.status !== 'connected') return;
    let current = true;
    void Promise.all([
      call('setup.status'),
      call('agents.list'),
      call('tasks.list', { limit: 500 }),
    ])
      .then(([status, agents, tasks]) => {
        if (!current) return;
        // Someone whose agents already finished work is not new: a stopped secure room or a
        // locked vault is theirs to fix from Needs you, not a reason to start the guide again.
        const used =
          agents.some((a) => a.id !== BUILDER && !a.role) &&
          tasks.some((t) => t.agentId !== BUILDER && t.status === 'done');
        if (used || welcomeStep(status, agents, tasks) === 'done') setOnboarded();
        else setView({ kind: 'welcome' });
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [server.status, setView]);
  const ctx: AppContext = {
    model,
    dispatch,
    server,
    call,
    loadEvents,
    act,
    setView: navigate,
    deleteAgent: setDeleting,
  };
  const team = model.agents.filter((a) => a.id !== BUILDER && !a.role);
  return (
    <Ctx.Provider value={ctx}>
      <div className="main-content">
        {(view.kind === 'settings' || view.kind === 'inbox') && <ConnectionBanner />}
        <div className="main-body">
          {view.kind === 'settings' ? (
            <SettingsView section={view.section} role={view.role} />
          ) : view.kind === 'inbox' ? (
            <NeedsYouView update={update} onPostpone={onPostpone} />
          ) : view.kind === 'welcome' ? (
            <WelcomeView
              onFinish={() =>
                setView(team[0] ? { kind: 'agent', agentId: team[0].id } : { kind: 'builder' })
              }
            />
          ) : server.status !== 'connected' ? (
            <StartingView />
          ) : (
            <>
              {view.kind === 'agent' && (
                <AgentView
                  key={`${view.agentId}:${view.taskId ?? ''}`}
                  agentId={view.agentId}
                  taskId={view.taskId}
                />
              )}
              {view.kind === 'builder' && <BuilderView />}
              {view.kind === 'usage' && <UsageView />}
            </>
          )}
        </div>
      </div>
      {deleting && (
        <DeleteAgentDialog
          agentId={deleting}
          onClose={() => {
            setDeleting(undefined);
            if (
              view.kind === 'agent' &&
              view.agentId === deleting &&
              !model.agents.some((a) => a.id === deleting)
            )
              navigate({ kind: 'builder' });
          }}
        />
      )}
    </Ctx.Provider>
  );
}

/** Says so while the window is not talking to the daemon; otherwise the sidebar is enough. */
function ConnectionBanner() {
  const { server, act } = useApp();
  if (server.status === 'connected') return null;
  return (
    <div className={`conn-banner conn-${server.status}`} role="status">
      <span className={`dot dot-${server.status}`} />
      <span className="grow">
        {server.status === 'connecting'
          ? 'Starting Anchi’s background service…'
          : `Anchi’s background service does not answer${server.error ? `: ${sanitizeLine(server.error)}` : ''}`}
      </span>
      {server.status === 'error' && (
        <button
          type="button"
          className="btn btn-small"
          onClick={() => void act(() => window.anchi.reconnect())}
        >
          Try again
        </button>
      )}
    </div>
  );
}

function SideButton({
  label,
  icon,
  active,
  badge,
  onClick,
}: {
  label: string;
  icon: 'inbox' | 'chart' | 'gear' | 'plus';
  active: boolean;
  badge?: number;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`side-button ${active ? 'active' : ''}`}
      aria-label={badge ? `${label}, ${badge} waiting` : label}
      aria-current={active ? 'page' : undefined}
      onClick={onClick}
    >
      <Icon name={icon} size={18} />
      <span className="grow ellipsis">{label}</span>
      {!!badge && <span className="badge">{badge}</span>}
    </button>
  );
}
