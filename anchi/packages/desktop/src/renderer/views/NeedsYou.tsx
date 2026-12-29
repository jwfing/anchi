import { sanitizeLine } from '@anchi/core/sanitize';
import type { Approval, SandboxPlaceStatus } from '@anchi/protocol';
import { useMemo, useState } from 'react';
import type { ReleaseUpdate, ServerState } from '../api.ts';
import { useApp } from '../App.tsx';
import { message, SIGN_IN } from '../api.ts';
import type { Model } from '../model.ts';
import { Icon, type IconName } from '../ui.tsx';
import { onHost, roomDown, vaultLocked, vaultUnlocked } from '../vault.tsx';
import { ApprovalCard } from './Approvals.tsx';
import { BACKEND } from './Sandboxes.tsx';

/** Something other than a held write that waits for the user. */
export type Notice =
  | { kind: 'vault' }
  /** The VM is stopped, or its parts were installed by another version of Anchi. */
  | { kind: 'room'; outdated: boolean; host?: true }
  | { kind: 'connection'; error?: string }
  /** A finished task whose cloud sandbox is still there, and billed. */
  | { kind: 'sandbox'; agent: string; task: string; title: string }
  /** No sandbox can be made in this place until the user signs in again. */
  | { kind: 'signin'; place: 'local' | 'remote'; backend: SandboxPlaceStatus['backend'] }
  | { kind: 'aws'; profile: string; command: string | null }
  | { kind: 'upgrade'; version: string }
  | { kind: 'update'; update: ReleaseUpdate };

export interface Attention {
  approvals: Approval[];
  notices: Notice[];
}

/**
 * Everything that waits for a decision: held writes first, oldest first, then what keeps agents
 * from working.
 */
export function attention(
  model: Model,
  server: ServerState,
  update: ReleaseUpdate | null,
): Attention {
  const approvals = [...model.approvals].sort((a, b) => a.createdAt - b.createdAt);
  const notices: Notice[] = [];
  if (server.status === 'error') notices.push({ kind: 'connection', error: server.error });
  if (server.status === 'connected') {
    const { setup } = model;
    if (setup) {
      // One never set up belongs to Getting started, not here.
      const down = roomDown(setup);
      if (down)
        notices.push({
          kind: 'room',
          outdated: down === 'outdated',
          ...(onHost(setup) ? { host: true } : {}),
        });
      else if (vaultLocked(setup)) notices.push({ kind: 'vault' });
      const aws = setup.connectors?.find((c) => c.id === 'aws')?.loginEnded;
      if (aws) notices.push({ kind: 'aws', ...aws });
    }
    for (const { place, backend, signedOut } of model.places ?? [])
      if (signedOut) notices.push({ kind: 'signin', place, backend });
    for (const agent of model.agents)
      for (const task of agent.kept ?? [])
        if (agent.remoteTasks?.includes(task))
          notices.push({
            kind: 'sandbox',
            agent: agent.id,
            task,
            title: model.tasks[task]?.title ?? task,
          });
  }
  // Upgrading the service brings this app along: one notice says it.
  if (server.newer && server.install === 'release') {
    if (!server.upgrading) notices.push({ kind: 'upgrade', version: server.newer });
  } else if (update) notices.push({ kind: 'update', update });
  return { approvals, notices };
}

export function attentionCount(a: Attention): number {
  return a.approvals.length + a.notices.length;
}

/** One inbox for held writes and for what else needs the user. */
export function NeedsYouView({
  update,
  onPostpone,
}: {
  update: ReleaseUpdate | null;
  onPostpone: () => void;
}) {
  const { model, server, setView } = useApp();
  const { approvals, notices } = useMemo(
    () => attention(model, server, update),
    [model, server, update],
  );
  return (
    <main className="main scroll inbox">
      <div className="inbox-col">
        <div className="col gap-s">
          <h1>Needs you</h1>
          <p className="muted">Everything waiting for a decision, in one place.</p>
        </div>
        {approvals.map((approval) => (
          <div key={approval.id} className="inbox-item">
            <ApprovalCard approval={approval} full />
            <button
              type="button"
              className="link small"
              onClick={() => setView({ kind: 'agent', agentId: approval.agent })}
            >
              Open the conversation with @{approval.agent}
            </button>
          </div>
        ))}
        {notices.map((n) => (
          <NoticeCard
            key={
              n.kind === 'sandbox'
                ? `sandbox:${n.task}`
                : n.kind === 'signin'
                  ? `signin:${n.backend}`
                  : n.kind
            }
            notice={n}
            onPostpone={onPostpone}
          />
        ))}
        {!approvals.length && !notices.length && (
          <div className="inbox-empty">
            <Icon name="check" size={20} />
            <span className="strong">Nothing needs you right now.</span>
            <span className="small muted">
              Writes that wait for your approval appear here and in the agent’s conversation. One
              left waiting is refused when its time runs out.
            </span>
          </div>
        )}
        {approvals.length > 0 && (
          <p className="small muted">
            What you approve is what is sent. A write left waiting is refused when its time runs
            out.
          </p>
        )}
      </div>
    </main>
  );
}

function NoticeCard({ notice: n, onPostpone }: { notice: Notice; onPostpone: () => void }) {
  const { act, call, setView } = useApp();
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  let icon: IconName;
  let title: string;
  let detail: string;
  let actions: React.ReactNode;
  switch (n.kind) {
    case 'vault':
    case 'room': {
      const room = n.kind === 'room';
      icon = 'lock';
      const host = n.kind === 'room' && !!n.host;
      const outdated = n.kind === 'room' && n.outdated;
      title = !room
        ? 'The vault is locked'
        : `${host ? 'Anchi’s services' : 'The secure room'} ${
            outdated ? (host ? 'need' : 'needs') + ' an update' : `${host ? 'are' : 'is'} stopped`
          }`;
      detail = !room
        ? 'Agents cannot use your accounts until it is unlocked. Nothing was lost: a restart locks it.'
        : outdated
          ? 'It was set up by another version of Anchi. Updating keeps agents, history and accounts.'
          : `Agents cannot start a task until ${host ? 'they run' : 'it runs'} again.`;
      // Starting, updating and unlocking are one operation, confirmed in a system dialog.
      const prepare = async () => {
        setBusy(true);
        const done = await act(
          async () => {
            const status = await call('setup.status');
            return call('setup.prepare', {
              runtime: status.preparedRuntimes?.[0] ?? 'codex',
              confirm: true,
            });
          },
          !room ? 'Vault unlocked' : host ? 'Services running' : 'Secure room ready',
        );
        setBusy(false);
        if (done) vaultUnlocked();
      };
      const verb = !room ? 'Unlock' : outdated ? 'Update' : 'Start';
      actions = (
        <button type="button" className="btn" disabled={busy} onClick={() => void prepare()}>
          {busy ? 'Working…' : verb}
        </button>
      );
      break;
    }
    case 'connection':
      icon = 'server';
      title = 'Anchi’s background service does not answer';
      detail = sanitizeLine(n.error ?? 'Agents keep their last known state.');
      actions = (
        <button
          type="button"
          className="btn"
          onClick={() => void act(() => window.anchi.reconnect())}
        >
          Try again
        </button>
      );
      break;
    case 'sandbox':
      icon = 'server';
      title = `A cloud sandbox of @${sanitizeLine(n.agent)} is still there, and billed`;
      detail = `“${sanitizeLine(n.title)}” has ended, but its sandbox could not be removed. Anchi tries again every ten minutes while it runs; the conversation has its name, should you want to remove it yourself.`;
      actions = (
        <button
          type="button"
          className="btn"
          onClick={() => setView({ kind: 'agent', agentId: n.agent, taskId: n.task })}
        >
          Open the task
        </button>
      );
      break;
    case 'signin':
      icon = 'key';
      title = `${BACKEND[n.backend]} needs you to sign in`;
      detail = `No task can start ${n.place === 'local' ? 'on this computer' : 'in the cloud'} until then. Run ${SIGN_IN[n.backend]} in a terminal. Anchi notices within a minute.`;
      actions = (
        <button
          type="button"
          className="btn"
          onClick={() =>
            void act(async () => {
              await window.anchi.copySandboxLogin(n.backend);
              setCopied(true);
            })
          }
        >
          {copied ? 'Copied' : 'Copy command'}
        </button>
      );
      break;
    case 'aws': {
      const command = n.command && sanitizeLine(n.command);
      icon = 'key';
      title = 'The AWS login has ended';
      detail = `Agents cannot use AWS until you log in again. ${
        command
          ? `Run ${command} in a terminal.`
          : `Renew the credentials of the profile ${sanitizeLine(n.profile)} in a terminal.`
      } Anchi notices within a minute.`;
      actions = command && (
        <button
          type="button"
          className="btn"
          onClick={() =>
            void act(async () => {
              await window.anchi.copyAwsLogin();
              setCopied(true);
            })
          }
        >
          {copied ? 'Copied' : 'Copy command'}
        </button>
      );
      break;
    }
    case 'upgrade':
      icon = 'sparkle';
      title = `Anchi ${sanitizeLine(n.version)} is available`;
      detail = 'Upgrading keeps agents, history and accounts. It waits until no task is running.';
      actions = (
        <button
          type="button"
          className="btn"
          onClick={() => setView({ kind: 'settings', section: 'about' })}
        >
          Open About & updates
        </button>
      );
      break;
    case 'update':
      icon = 'sparkle';
      title = `Anchi ${sanitizeLine(n.update.version)} is available for this app`;
      detail = `You are using ${sanitizeLine(n.update.currentVersion)}. Run anchi update in a terminal, then reopen Anchi after your tasks finish.`;
      actions = (
        <>
          <button type="button" className="btn btn-ghost" onClick={onPostpone}>
            Remind me tomorrow
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => void act(() => window.anchi.openExternal(n.update.url))}
          >
            What’s new
          </button>
          <button
            type="button"
            className="btn"
            onClick={() =>
              void window.anchi.copyUpdateCommand().then(
                () => setCopied(true),
                (err) => void act(() => Promise.reject(new Error(message(err)))),
              )
            }
          >
            {copied ? 'Copied' : 'Copy command'}
          </button>
        </>
      );
      break;
  }
  return (
    <section className="notice" aria-label={title}>
      <span className="notice-icon">
        <Icon name={icon} size={18} />
      </span>
      <span className="col grow min0 gap-s">
        <span className="strong">{title}</span>
        <span className="small muted">{detail}</span>
      </span>
      <span className="row gap notice-actions">{actions}</span>
    </section>
  );
}
