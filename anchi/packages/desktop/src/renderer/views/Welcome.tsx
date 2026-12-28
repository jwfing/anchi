import { sanitizeLine } from '@anchi/core/sanitize';
import {
  FIRST_TASK,
  nextSetupAction,
  runtimeReady,
  suggestedRuntime,
  welcomeStep,
  type WelcomeStep,
} from '@anchi/core/welcome';
import type { Notifications, SandboxPlaceStatus, SetupStatus } from '@anchi/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';
import { BUILDER, useApp } from '../App.tsx';
import { accountName, Icon } from '../ui.tsx';
import { message } from '../api.ts';
import { onHost } from '../vault.tsx';
import { CodexSignIn, Runtimes, SandboxPlaces, ServerCard, useSandboxes } from './Settings.tsx';

/**
 * Whether this window finished or skipped the guide for a server: a server switched to later may
 * still need preparing. Storage may be refused.
 */
export function onboarded(server: string): boolean {
  try {
    return localStorage.getItem(`anchi.onboarded:${server}`) === '1';
  } catch {
    return false;
  }
}
export function setOnboarded(server: string) {
  try {
    localStorage.setItem(`anchi.onboarded:${server}`, '1');
  } catch {
    // The guide shows again next time.
  }
}

/** The guide's stages, in order; each covers one or more of the daemon's welcome steps. */
type Stage = 'machine' | 'prepare' | 'runtime' | 'start';
const STAGES: { id: Stage; title: string; covers: WelcomeStep[] }[] = [
  { id: 'machine', title: 'Choose where Anchi runs', covers: [] },
  { id: 'prepare', title: 'Prepare the environment', covers: ['environment', 'vault'] },
  { id: 'runtime', title: 'Connect a runtime', covers: ['runtime'] },
  { id: 'start', title: 'Meet your first agent', covers: ['agent', 'task'] },
];

/** The stage a status puts the user in, once the machine is chosen. */
export function stageFor(step: WelcomeStep): Stage | 'done' {
  return step === 'done' ? 'done' : STAGES.find((s) => s.covers.includes(step))!.id;
}

/** Whether the place tasks go to by default can take one. */
export const sandboxesReady = (places: SandboxPlaceStatus[]): boolean =>
  places.some((p) => p.default && !p.problem);

const STARTERS = [
  { label: 'Review a function', text: FIRST_TASK },
  {
    label: 'Summarize notes',
    text: 'Summarize these notes in three bullet points, then list the action items:\n\nMet the infra team. Database migration moves to next Tuesday. Alice owns the rollback plan. We still need a decision on the backup window; Bob will ask finance about the storage budget.',
  },
  {
    label: 'Explain a command',
    text: 'Explain what `find . -name "*.log" -mtime +7 -delete` does, what could go wrong, and a safer way to run it first. Do not run it.',
  },
];

export function WelcomeView({ onFinish }: { onFinish: () => void }) {
  const { model, server, act, setView, call } = useApp();
  const [status, setStatus] = useState<SetupStatus>();
  const [machines, setMachines] = useState(false);
  const [details, setDetails] = useState(false);
  const [failed, setFailed] = useState('');
  const [lines, setLines] = useState<string[]>([]);
  const [preparing, setPreparing] = useState(false);

  const refresh = useCallback(() => {
    void call('setup.status')
      .then(setStatus)
      .catch(() => setStatus(undefined));
  }, [call]);
  useEffect(() => {
    if (server.status === 'connected') refresh();
  }, [server.status, server.name, refresh]);
  useEffect(
    () =>
      window.anchi.onNotify((origin, name, params) => {
        if (origin !== server.name || name !== 'setup') return;
        const { line } = params as Notifications['setup'];
        setLines((l) => [...l.slice(-200), sanitizeLine(line)]);
      }),
    [server.name],
  );
  // A preparation started elsewhere (or before the window closed) is followed until it ends.
  useEffect(() => {
    if (!status?.preparing) return;
    const timer = setInterval(refresh, 3000);
    return () => clearInterval(timer);
  }, [status?.preparing, refresh]);

  // Roles are not given tasks, so they are no first agent.
  const agents = model.agents.filter((a) => a.id !== BUILDER && !a.role && !a.peer);
  const step = status ? welcomeStep(status, model.agents, Object.values(model.tasks)) : undefined;
  const stage: Stage | 'done' = server.status !== 'connected' || !step ? 'machine' : stageFor(step);
  // On this computer tasks run in sandboxes behind Anchi's services; a server has a secure room.
  const host = status ? onHost(status) : server.name === 'local';
  const sandboxes = useSandboxes(host && (stage === 'start' || stage === 'runtime'));
  // The three cards: the services or the secure room (with where it runs), an AI account, the first agent.
  const at = stage === 'done' ? 3 : stage === 'start' ? 2 : stage === 'runtime' ? 1 : 0;
  const state = (n: number) => (n < at ? 'done' : n === at ? 'now' : 'later');
  const where = server.name === 'local' ? 'this computer' : sanitizeLine(server.label);

  const prepare = async () => {
    if (!status) return;
    setPreparing(true);
    setFailed('');
    setLines([]);
    try {
      await call('setup.prepare', { runtime: suggestedRuntime(status), confirm: true });
    } catch (err) {
      // Declining the system dialog is not a failure to explain.
      const text = message(err);
      if (text !== 'cancelled') setFailed(sanitizeLine(text));
    }
    setPreparing(false);
    refresh();
  };

  // A machine that was never set up is prepared as soon as the guide knows it: the system
  // dialog still asks first, and declining it leaves the Set up button. Once per guide.
  const offered = useRef(false);
  useEffect(() => {
    if (offered.current || !status || preparing || status.preparing) return;
    if (server.status !== 'connected' || status.host?.missing.length) return;
    if (nextSetupAction(status) !== 'install' || status.installed) return;
    offered.current = true;
    void prepare();
  }, [status, server.status]);

  const startAgent = async () => {
    if (!status) return;
    const proposal = await act(() =>
      call('agents.createPreview', {
        agentId: first,
        runtime: suggestedRuntime(status),
        ...(host ? { roles: ['dev', 'reviewer', 'sysop'] } : {}),
      }),
    );
    if (!proposal) return;
    await act(() => call('builder.apply', { proposalId: proposal.id }), `@${first} created`);
  };

  const giveTask = async (text: string) => {
    const agent = agents[0];
    if (!agent) return;
    const task = await act(() => call('tasks.create', { agentId: agent.id, text }));
    if (!task) return;
    setOnboarded(server.name);
    onFinish();
    setView({ kind: 'agent', agentId: agent.id });
  };

  const ready = host ? 'the services run' : 'the secure room is ready';
  // What keeps this computer from running a task; with sandboxes off, it takes no sign-in either.
  const first = host ? 'lead' : 'assistant';
  const off = host && sandboxes.places?.length === 0;
  const blocked = host && sandboxes.places && !sandboxesReady(sandboxes.places) && (
    <>
      <span>Tasks need a place to run first.</span>
      <SandboxPlaces places={sandboxes.places} />
      <div className="row">
        <button type="button" className="btn" onClick={sandboxes.refresh}>
          Check again
        </button>
      </div>
    </>
  );
  const mark = (n: number) => (
    <span className={`step-mark step-${state(n)}`}>
      {state(n) === 'done' ? <Icon name="check" size={14} /> : n + 1}
    </span>
  );
  const finish = () => {
    setOnboarded(server.name);
    onFinish();
  };

  return (
    <main className="main welcome">
      <aside className="welcome-promise">
        <div className="col gap-m">
          <h1>Agents that work for you, sealed off from your computer.</h1>
          <Promise
            icon="key"
            title="Your accounts stay in a vault"
            text={`Agents use GitHub or ${host ? 'Slack' : 'Gmail'} through Anchi. They never see the password or the token.`}
          />
          <Promise
            icon="lock"
            title={`Every task runs in ${host ? 'a sandbox of its own' : 'its own sealed cell'}`}
            text="It cannot read the files on your computer."
          />
          <Promise
            icon="shield"
            title="Risky actions wait for you"
            text="Sending, posting and merging ask first. You approve or deny in one click."
          />
        </div>
        <span className="small muted">
          Runs on {where}.{' '}
          <button type="button" className="link" onClick={() => setMachines(!machines)}>
            {machines ? 'Hide machines' : 'Use another machine'}
          </button>
        </span>
      </aside>
      <div className="welcome-steps scroll">
        <div className="row between">
          <div className="col gap-s">
            <h2 className="welcome-title">Three steps to your first agent</h2>
            <span className="muted">Each opens once the one before it is done.</span>
          </div>
          <button type="button" className="btn" onClick={finish}>
            {stage === 'done' ? 'Go to your agents' : 'Skip for now'}
          </button>
        </div>

        {(machines || server.status !== 'connected') && (
          <section className="card">
            <h3>Where Anchi runs</h3>
            <p className="small muted">
              Anchi keeps its agents, accounts and task cells on one machine. Start with this
              computer; a remote server can be added now or later.
            </p>
            <ServerCard />
          </section>
        )}

        <section
          className={`step-card step-card-${state(0)}`}
          aria-current={at === 0 ? 'step' : undefined}
        >
          {mark(0)}
          <div className="col grow gap-s min0">
            <div className="row between">
              <h3>
                {host
                  ? at > 0
                    ? 'Anchi’s services are running'
                    : 'Start Anchi’s services'
                  : at > 0
                    ? 'The secure room is ready'
                    : 'Set up the secure room'}
              </h3>
              {lines.length > 0 && (
                <button type="button" className="link small" onClick={() => setDetails(!details)}>
                  {details ? 'Hide details' : 'Show details'}
                </button>
              )}
            </div>
            {server.status !== 'connected' ? (
              <span className="small muted">
                {server.status === 'error'
                  ? `Anchi cannot reach ${where}. Choose a machine above.`
                  : `Starting Anchi on ${where}…`}
              </span>
            ) : at > 0 ? (
              <span className="small muted">
                {host
                  ? 'The gatekeeper between your agents and the network, and the vault that holds your accounts, on this computer.'
                  : `The sealed space agents run in, and the vault that holds your accounts, on ${where}.`}
              </span>
            ) : status?.host?.missing.length ? (
              <>
                <span>Anchi needs {status.host.missing.join(', ')} first.</span>
                <pre className="mono small">{status.host.installHint}</pre>
                <div className="row">
                  <button type="button" className="btn" onClick={refresh}>
                    Check again
                  </button>
                </div>
              </>
            ) : (
              status && (
                <>
                  <span className="small muted">
                    {host && ['vm-start', 'install'].includes(nextSetupAction(status) ?? '')
                      ? 'Starts the gatekeeper between your agents and the network, and the vault, on this computer.'
                      : nextSetupAction(status) === 'vm-start'
                        ? 'The secure room is stopped. Setting up starts it.'
                        : nextSetupAction(status) === 'install'
                          ? `Installs the sealed space agents run in, the vault and the gatekeeper on ${where}. The first time takes several minutes.`
                          : 'Unlocks the vault that holds your accounts.'}
                  </span>
                  <div className="row gap">
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={preparing || !!status.preparing}
                      onClick={() => void prepare()}
                    >
                      {preparing || status.preparing ? 'Setting up…' : 'Set up'}
                    </button>
                    <span className="small muted">
                      Anchi asks once before it {host ? 'starts them' : 'installs anything'}.
                    </span>
                  </div>
                  {(preparing || status.preparing) && (
                    <div className="progress-bar" role="progressbar" aria-label="Setting up">
                      <span />
                    </div>
                  )}
                  {failed && !preparing && (
                    <div className="thread-recover" role="alert">
                      <span className="small grow">
                        Setting up stopped: {failed} What already finished is kept; setting up again
                        continues from there.
                      </span>
                      <button
                        type="button"
                        className="btn btn-small"
                        onClick={() => void prepare()}
                      >
                        Try again
                      </button>
                    </div>
                  )}
                </>
              )
            )}
            {details && lines.length > 0 && (
              <pre className="setup-log mono small" aria-live="polite">
                {lines.slice(-12).join('\n')}
              </pre>
            )}
            {(preparing || status?.preparing) && !details && lines.length > 0 && (
              <span className="small muted ellipsis" aria-live="polite">
                {lines.at(-1)}
              </span>
            )}
          </div>
        </section>

        <section
          className={`step-card step-card-${state(1)}`}
          aria-current={at === 1 ? 'step' : undefined}
        >
          {mark(1)}
          <div className="col grow gap-s min0">
            <h3>{at > 1 ? 'An AI account is connected' : 'Sign in to an AI account'}</h3>
            <span className="small muted">
              {at < 1
                ? preparing || status?.preparing
                  ? `Claude and other providers are available as soon as ${ready}.`
                  : `Available as soon as ${ready}.`
                : `Agents think with an account you already have: ChatGPT${host ? ' or Claude' : ', Claude, or any OpenAI-compatible provider'}. One is enough.`}
            </span>
            {at === 0 && status && (preparing || status.preparing) && (
              <div className="col gap-s">
                <span className="small">
                  While {host ? 'the services start' : 'the secure room is being set up'}, you can
                  already sign in to ChatGPT. Anchi stores the login in the vault as soon as it
                  exists.
                </span>
                <CodexSignIn server={server.name} connected={false} onDone={refresh} />
              </div>
            )}
            {at === 1 && off && blocked}
            {at === 1 && !off && status && (
              <>
                <Runtimes status={status} server={server.name} onChange={refresh} />
                {runtimeReady(status) && (
                  <div className="row">
                    <button type="button" className="btn btn-primary" onClick={refresh}>
                      Continue
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        </section>

        <section
          className={`step-card step-card-${state(2)}`}
          aria-current={at === 2 ? 'step' : undefined}
        >
          {mark(2)}
          <div className="col grow gap-s min0">
            <h3>
              {at > 2
                ? 'You are set up'
                : at === 2 && agents.length
                  ? `Give ${agents[0]!.id} a first task`
                  : 'Meet your first agent'}
            </h3>
            {at < 2 && (
              <span className="small muted">
                {host
                  ? 'Make an agent that leads a team of temporary ones, and give it a first task.'
                  : 'Make an agent and give it a first task. It gets none of your accounts.'}
              </span>
            )}
            {at === 2 && blocked}
            {at === 2 &&
              status &&
              (agents.length ? (
                blocked ? null : (
                  <>
                    <span className="small muted">
                      Each runs in its own {host ? 'sandbox' : 'cell'} and shows up in the agent's
                      conversation.
                    </span>
                    <div className="starters">
                      {STARTERS.map((s) => (
                        <button
                          type="button"
                          key={s.label}
                          className="starter"
                          onClick={() => void giveTask(s.text)}
                        >
                          <span className="strong">{s.label}</span>
                          <span className="small muted">{s.text.split('\n')[0]}</span>
                        </button>
                      ))}
                    </div>
                  </>
                )
              ) : (
                <>
                  <span className="small muted">
                    @{first} thinks with {accountName(suggestedRuntime(status))}, with no
                    connections of its own and no access to your files.{' '}
                    {host
                      ? 'It leads: for real work it makes temporary task agents that develop, review or investigate, with the accounts you connect in Settings.'
                      : ''}{' '}
                    Change it later, or describe other agents under New agent.
                  </span>
                  <div className="row">
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => void startAgent()}
                    >
                      Create @{first}
                    </button>
                  </div>
                </>
              ))}
            {at > 2 && (
              <span className="small muted">
                Your agents are ready. Describe new ones under New agent, or give one a task.
              </span>
            )}
          </div>
        </section>

        <div className="recovery">
          <Icon name="key" size={18} />
          <span className="col grow gap-xs">
            <span className="strong">Keep a copy of your recovery key</span>
            <span className="small">
              <span className="mono">~/.config/anchi/vault.key</span> on {where} is the only way to
              read the accounts you connect. Back it up once {ready}.
            </span>
          </span>
        </div>
      </div>
    </main>
  );
}

function Promise({
  icon,
  title,
  text,
}: {
  icon: 'key' | 'lock' | 'shield';
  title: string;
  text: string;
}) {
  return (
    <div className="row gap top">
      <span className="template-icon promise-icon">
        <Icon name={icon} size={18} />
      </span>
      <span className="col gap-xs">
        <span className="strong">{title}</span>
        <span className="small muted">{text}</span>
      </span>
    </div>
  );
}
