import { sanitizeLine } from '@anchi/core/sanitize';
import type { CloudProvider, SandboxPlaceStatus, SandboxSettingsInfo } from '@anchi/protocol';
import { useCallback, useEffect, useState } from 'react';
import { useApp } from '../App.tsx';
import { message } from '../api.ts';

const PLACE: Record<SandboxPlaceStatus['place'], string> = {
  local: 'This computer',
  remote: 'Cloud',
};
/** What a place is made with, in the user's words. */
export const BACKEND: Record<SandboxPlaceStatus['backend'], string> = {
  sbx: 'Docker Sandboxes',
  instabox: 'instabox',
};

/** The places tasks can run in, asked again on demand; undefined until the first answer. */
export function useSandboxes(active = true) {
  const { call, server } = useApp();
  const [places, setPlaces] = useState<SandboxPlaceStatus[]>();
  const [error, setError] = useState('');
  const refresh = useCallback(() => {
    setPlaces(undefined);
    setError('');
    void call('sandboxes.status').then(setPlaces, (err) => setError(sanitizeLine(message(err))));
  }, [call]);
  useEffect(() => {
    if (active && server.status === 'connected') refresh();
  }, [active, server.status, refresh]);
  return { places, error, refresh };
}

function Ready({ place }: { place?: SandboxPlaceStatus }) {
  if (!place) return <span className="tag tag-off">Checking…</span>;
  return (
    <span className={`tag ${place.problem ? 'tag-warn' : 'tag-ok'}`}>
      {place.problem ? 'Not ready' : 'Ready'}
    </span>
  );
}

/** For the guide: whether tasks can run yet, and the way there. */
export function SandboxPlaces({
  places,
  onTurnOn,
}: {
  places: SandboxPlaceStatus[];
  onTurnOn: () => void;
}) {
  const { act, call } = useApp();
  if (!places.length)
    return (
      <div className="col gap-s">
        <span className="small muted">
          Each task gets a sandbox of its own on this computer, made with Docker Sandboxes. You can
          add a cloud provider later, under Settings → Sandboxes.
        </span>
        <div className="row">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() =>
              void act(() => call('sandboxes.update', { cloud: null, taskAgents: 'local' })).then(
                (done) => done && onTurnOn(),
              )
            }
          >
            Turn on sandboxes
          </button>
        </div>
      </div>
    );
  return (
    <>
      {places.map((p) => (
        <div key={p.place} className="col gap-xs">
          <div className="row gap">
            <span className="strong">{PLACE[p.place]}</span>
            <span className="small muted grow">{BACKEND[p.backend]}</span>
            <Ready place={p} />
          </div>
          {p.problem && <span className="small tone-warn">{sanitizeLine(p.problem)}</span>}
        </div>
      ))}
    </>
  );
}

/** Where tasks run: on this computer, and with a cloud provider when the user chose one. */
export function Sandboxes() {
  const { act, call, server } = useApp();
  const { places, error, refresh } = useSandboxes();
  const [settings, setSettings] = useState<SandboxSettingsInfo>();
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (server.status === 'connected')
      void act(() => call('sandboxes.settings')).then((s) => s && setSettings(s));
  }, [act, call, server.status]);
  const save = async (cloud: CloudProvider | null, taskAgents: 'local' | 'remote') => {
    setSaving(true);
    const saved = await act(() => call('sandboxes.update', { cloud, taskAgents }), 'Saved');
    setSaving(false);
    if (!saved) return;
    setSettings(saved);
    refresh();
  };
  if (!settings) return <p className="small muted">Loading…</p>;
  const { on, cloud, taskAgents, providers, exceptions, agentsInCloud } = settings;
  const at = (place: SandboxPlaceStatus['place']) => places?.find((p) => p.place === place);
  const problem = (place: SandboxPlaceStatus['place']) => {
    const text = at(place)?.problem;
    return text && <span className="small tone-warn">{sanitizeLine(text)}</span>;
  };
  // The older form can leave this computer out; a change here brings it back.
  const local = on && (!places || !!at('local'));
  return (
    <>
      {error && <div className="banner banner-error">{error}</div>}
      <section className="card" aria-label="Local sandboxes">
        <div className="row between">
          <h2>Local</h2>
          {local ? <Ready place={at('local')} /> : <span className="tag tag-off">Off</span>}
        </div>
        <p className="small muted">
          On this computer, with Docker Sandboxes. Your own agents, such as a conductor, always run
          here.
        </p>
        {problem('local')}
        <div className="row">
          {on ? (
            <button type="button" className="btn btn-small" onClick={refresh}>
              Check again
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-primary"
              disabled={saving}
              onClick={() => void save(null, 'local')}
            >
              Turn on sandboxes
            </button>
          )}
        </div>
      </section>
      <section className="card" aria-label="Cloud sandboxes">
        <div className="row between">
          <h2>Cloud</h2>
          {cloud ? <Ready place={at('remote')} /> : <span className="tag tag-off">Off</span>}
        </div>
        <p className="small muted">
          Machines a provider makes for one task and deletes after it, billed to your account there.
          They need Anchi on this computer: tasks stop making progress while it sleeps.
        </p>
        <label className="field">
          <span className="small strong">Provider</span>
          <select
            aria-label="Cloud provider"
            value={cloud ?? ''}
            disabled={!on || saving}
            onChange={(e) => {
              const next = (e.target.value || null) as CloudProvider | null;
              void save(next, next ? (taskAgents ?? 'local') : 'local');
            }}
          >
            <option value="">None: keep everything on this computer</option>
            {providers.map((p) => (
              <option key={p} value={p}>
                {BACKEND[p]}
              </option>
            ))}
          </select>
        </label>
        {problem('remote')}
        {cloud && (
          <div className="row">
            <button type="button" className="btn btn-small" onClick={refresh}>
              Check again
            </button>
          </div>
        )}
      </section>
      <section className="card">
        <h2>Task agents</h2>
        <p className="small muted">
          The temporary agents a conductor makes from roles. It can choose another place for a task;
          this is where they run when it does not.
        </p>
        <label className="field">
          <span className="small strong">Run them</span>
          <select
            aria-label="Where task agents run"
            value={taskAgents ?? ''}
            disabled={!cloud || saving}
            onChange={(e) => void save(cloud, e.target.value as 'local' | 'remote')}
          >
            {taskAgents === null && (
              <option value="" disabled>
                Differs per role
              </option>
            )}
            <option value="local">On this computer</option>
            <option value="remote">In the cloud</option>
          </select>
        </label>
        {!cloud && <span className="small muted">Choose a cloud provider to change this.</span>}
        {(exceptions.length > 0 || agentsInCloud) && (
          <span className="small muted">
            {exceptions.length > 0
              ? `settings.yaml names a place for ${exceptions.map((id) => `@${sanitizeLine(id)}`).join(', ')}.`
              : 'settings.yaml sends your own agents to the cloud too.'}{' '}
            A change on this page replaces that with the choices here.
          </span>
        )}
      </section>
      <p className="small muted">
        A sandbox is deleted with its files ten idle minutes after its task’s last turn. A change
        here holds for new sandboxes.
      </p>
    </>
  );
}
