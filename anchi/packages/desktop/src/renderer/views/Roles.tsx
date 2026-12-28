import { sanitizeLine } from '@anchi/core/sanitize';
import type { RoleInfo, RolePatch, RoleSettings, RoleUpdate, RuntimeId } from '@anchi/protocol';
import { useCallback, useEffect, useState } from 'react';
import { accessWords, LEVELS, type Level } from '../access.ts';
import { message } from '../api.ts';
import { useApp } from '../App.tsx';
import { ConnectorLogo, connectorName } from '../logos.tsx';
import { accountName, runtimeName } from '../ui.tsx';
import { Diff } from './Builder.tsx';

/** The selected machine's roles; undefined until it answers, and [] from an older daemon. */
export function useRoles(): { roles?: RoleInfo[]; refresh: () => void } {
  const { call, server } = useApp();
  const [roles, setRoles] = useState<RoleInfo[]>();
  const refresh = useCallback(() => {
    if (server.status !== 'connected') return;
    void call('roles.list')
      .then(setRoles)
      .catch(() => setRoles([]));
  }, [call, server.status, server.name]);
  useEffect(refresh, [refresh]);
  return { roles, refresh };
}

/** One line of a role: what it is for and the most its task agents may do. */
export function RoleWords({ role }: { role: RoleInfo }) {
  return (
    <span className="col min0 grow">
      <span className="strong">{sanitizeLine(role.id)}</span>
      <span className="small muted">
        {role.description ? `${sanitizeLine(role.description)}. ` : ''}
        {accessWords(role.access, connectorName)}
      </span>
      {role.error && <span className="small tone-bad">{sanitizeLine(role.error)}</span>}
    </span>
  );
}

/** The roles an agent may make task agents from. */
export function RoleChoices({
  roles,
  value,
  onChange,
}: {
  roles: RoleInfo[];
  value: string[];
  onChange: (next: string[]) => void;
}) {
  const gone = value.filter((id) => !roles.some((r) => r.id === id));
  return (
    <>
      {roles.map((r) => (
        <label key={r.id} className="check-row role-row">
          <input
            type="checkbox"
            checked={value.includes(r.id)}
            disabled={!!r.error && !value.includes(r.id)}
            onChange={() =>
              onChange(value.includes(r.id) ? value.filter((x) => x !== r.id) : [...value, r.id])
            }
          />
          <RoleWords role={r} />
        </label>
      ))}
      {gone.map((id) => (
        <label key={id} className="check-row">
          <input type="checkbox" checked onChange={() => onChange(value.filter((x) => x !== id))} />
          <span className="strong">{sanitizeLine(id)}</span>
          <span className="small tone-bad">this role does not exist</span>
        </label>
      ))}
    </>
  );
}

/** Settings → Roles: the kinds of task agent conductors make, and one role's settings. */
export function Roles({ role, onOpen }: { role?: string; onOpen: (id?: string) => void }) {
  const { roles, refresh } = useRoles();
  const [making, setMaking] = useState(false);
  const chosen = roles?.find((r) => r.id === role);
  if (making && roles)
    return (
      <RoleEditor
        roles={roles}
        onBack={() => setMaking(false)}
        onMade={(id) => {
          setMaking(false);
          refresh();
          onOpen(id);
        }}
      />
    );
  if (chosen)
    return (
      <RoleEditor
        key={chosen.id}
        role={chosen}
        onBack={() => {
          refresh();
          onOpen();
        }}
      />
    );
  return (
    <section className="card">
      {!!roles?.length && (
        <div className="row between">
          <span className="small muted">
            Which agents may use a role is set per agent, under Access.
          </span>
          <button type="button" className="btn btn-primary" onClick={() => setMaking(true)}>
            New role
          </button>
        </div>
      )}
      {!roles && <p className="small muted">Loading…</p>}
      {roles && !roles.length && (
        <p className="small muted">This machine’s Anchi has no roles yet. Update it to use them.</p>
      )}
      {roles?.map((r) => (
        <div key={r.id} className="check-row role-row">
          <RoleWords role={r} />
          <span className="chips">
            {r.runtimes.map((id) => (
              <span key={id} className="chip chip-off">
                {accountName(id)}
              </span>
            ))}
          </span>
          <span className={`tag ${r.file ? 'tag-ok' : 'tag-off'}`}>
            {r.file ? 'Yours' : 'As shipped'}
          </span>
          <button type="button" className="btn btn-small" onClick={() => onOpen(r.id)}>
            Edit
          </button>
        </div>
      ))}
      <p className="small muted">Your roles are files in ~/.anchi/roles.</p>
    </section>
  );
}

/** The fields of `draft` that differ from `current`, as `roles.update` takes them. */
export function rolePatch(
  current: RoleSettings['current'],
  draft: RoleSettings['current'],
): RolePatch {
  const patch: RolePatch = {};
  for (const key of Object.keys(draft) as (keyof RolePatch)[])
    if (JSON.stringify(current[key]) !== JSON.stringify(draft[key]))
      Object.assign(patch, { [key]: draft[key] });
  return patch;
}

const RUNTIMES: RuntimeId[] = ['claude-code', 'codex'];

const EMPTY: RoleSettings = {
  id: '',
  current: { description: '', runtimes: ['claude-code'], models: {}, access: {}, prompt: '' },
  rules: [],
  skills: [],
  keepFiles: false,
};

/** What `roles.create` is sent: every field that says something. */
export function newRolePatch(draft: RoleSettings['current']): RolePatch {
  const { runtimes, prompt, description, models, access } = draft;
  return {
    ...(description.trim() ? { description: description.trim() } : {}),
    runtimes,
    ...(Object.keys(models).length ? { models } : {}),
    ...(Object.keys(access).length ? { access } : {}),
    ...(prompt.trim() ? { prompt } : {}),
  };
}

/** One role's settings, or with `roles` instead of `role` those of a new one. */
export function RoleEditor({
  role,
  roles = [],
  onBack,
  onMade,
}: {
  role?: RoleInfo;
  roles?: RoleInfo[];
  onBack: () => void;
  onMade?: (id: string) => void;
}) {
  const { act, call, model } = useApp();
  const [settings, setSettings] = useState<RoleSettings | undefined>(role ? undefined : EMPTY);
  const [draft, setDraft] = useState<RoleSettings['current'] | undefined>(
    role ? undefined : EMPTY.current,
  );
  const [newId, setNewId] = useState('');
  const [from, setFrom] = useState('');
  const [review, setReview] = useState<RoleUpdate>();
  const [failed, setFailed] = useState('');
  const id = role?.id;
  const load = useCallback(() => {
    if (!id) return;
    setFailed('');
    void call('roles.get', { roleId: id })
      .then((s) => {
        setSettings(s);
        setDraft(s.current);
        setReview(undefined);
      })
      .catch((err: unknown) => setFailed(message(err)));
  }, [call, id]);
  useEffect(load, [load]);
  const back = (
    <div className="row">
      <button type="button" className="btn btn-small" onClick={onBack}>
        All roles
      </button>
    </div>
  );
  if (!settings || !draft)
    return (
      <>
        {back}
        <section className="card">
          <h2>{sanitizeLine(role?.id ?? '')}</h2>
          {failed ? (
            <div className="banner banner-error">
              This role cannot be used
              {role?.file ? ` until ${sanitizeLine(role.file)} is fixed` : ''}:{' '}
              {sanitizeLine(failed)}
            </div>
          ) : (
            <p className="small muted">Loading…</p>
          )}
        </section>
      </>
    );
  const { current } = settings;
  const patch = role ? rolePatch(current, draft) : newRolePatch(draft);
  const changes = role ? Object.keys(patch).length : 0;
  const target = role?.id ?? newId;
  const ready = role ? changes > 0 : !!newId && !!draft.prompt.trim();
  const method = role ? 'roles.update' : 'roles.create';
  const edit = (next: Partial<RoleSettings['current']>) => {
    setDraft({ ...draft, ...next });
    setReview(undefined);
  };
  const connected = new Set(
    [...(model.setup?.connectors ?? []), ...(model.setup?.services ?? [])]
      .filter((c) => c.connected)
      .map((c) => c.id as string),
  );
  // What a sandbox on this computer can use; the levels that are not enforced stay out.
  const connectors = [
    ...new Set([
      ...(model.setup?.connectors ?? []).map((c) => c.id as string),
      'slack',
      ...Object.keys(draft.access),
    ]),
  ];
  const runtimes = [...new Set([...draft.runtimes, ...RUNTIMES])];
  return (
    <>
      {back}
      <section className="card">
        <div className="row between">
          <h2>{role ? sanitizeLine(role.id) : 'New role'}</h2>
          {role && (
            <span className={`tag ${settings.file ? 'tag-ok' : 'tag-off'}`}>
              {settings.file ? 'Yours' : 'As shipped'}
            </span>
          )}
        </div>
        {!role && (
          <div className="row gap role-new">
            <label className="field grow">
              <span className="small strong">Name</span>
              <input
                value={newId}
                placeholder="designer"
                maxLength={40}
                spellCheck={false}
                onChange={(e) => {
                  setNewId(e.target.value.toLowerCase().replace(/[\s_]+/g, '-'));
                  setReview(undefined);
                }}
              />
            </label>
            <label className="field grow">
              <span className="small strong">Start from</span>
              <select
                value={from}
                onChange={(e) => {
                  const source = e.target.value;
                  if (!source) {
                    setFrom('');
                    return edit(EMPTY.current);
                  }
                  void act(() => call('roles.get', { roleId: source })).then((s) => {
                    if (!s) return;
                    setFrom(source);
                    // Conductors tell roles apart by it.
                    edit({ ...s.current, description: '' });
                  });
                }}
              >
                <option value="">An empty role</option>
                {roles
                  .filter((r) => r.runtimes.length)
                  .map((r) => (
                    <option key={r.id} value={r.id}>
                      A copy of {sanitizeLine(r.id)}
                    </option>
                  ))}
              </select>
            </label>
          </div>
        )}
        {from && (
          <p className="small muted">
            Copies what this page shows but the description. Rules per repository, skills and limits
            of {sanitizeLine(from)} stay with it.
          </p>
        )}
        {role?.error && <div className="banner banner-warn">{sanitizeLine(role.error)}</div>}
        <label className="field">
          <span className="small strong">Description</span>
          <input
            value={draft.description}
            onChange={(e) => edit({ description: e.target.value })}
          />
        </label>
        <p className="small muted">One line. A conductor chooses the role by it.</p>
      </section>

      <section className="card">
        <h2>AI account and model</h2>
        <p className="small muted">
          The accounts its task agents may think with. The first one is the default.
          {settings.differentRuntimeFrom
            ? ` It uses another one than ${sanitizeLine(settings.differentRuntimeFrom)} did for the same pull request.`
            : ''}
        </p>
        {runtimes.map((id) => {
          const at = draft.runtimes.indexOf(id);
          return (
            <div key={id} className="check-row">
              <label className="row gap-s grow">
                <input
                  type="checkbox"
                  checked={at >= 0}
                  // At least one stays.
                  disabled={at >= 0 && draft.runtimes.length === 1}
                  onChange={() =>
                    edit({
                      runtimes:
                        at >= 0 ? draft.runtimes.filter((r) => r !== id) : [...draft.runtimes, id],
                    })
                  }
                />
                <span className="strong">{accountName(id)}</span>
                <span className="small muted">{runtimeName(id)}</span>
              </label>
              {at === 0 && <span className="tag tag-off">Default</span>}
              {at > 0 && (
                <button
                  type="button"
                  className="btn btn-small"
                  onClick={() =>
                    edit({ runtimes: [id, ...draft.runtimes.filter((r) => r !== id)] })
                  }
                >
                  Make default
                </button>
              )}
              <input
                className="role-model"
                aria-label={`Model for ${accountName(id)}`}
                value={draft.models[id] ?? ''}
                placeholder="the account's default"
                spellCheck={false}
                disabled={at < 0}
                onChange={(e) => {
                  const { [id]: _, ...rest } = draft.models;
                  const value = e.target.value.trim();
                  edit({ models: value ? { ...rest, [id]: value } : rest });
                }}
              />
            </div>
          );
        })}
      </section>

      <section className="card">
        <h2>Access</h2>
        <p className="small muted">
          The most its task agents may do. A conductor can give less, never more. High-risk
          operations such as merging wait for you.
        </p>
        {connectors.map((id) => (
          <div key={id} className="check-row">
            <ConnectorLogo id={id} />
            <span className="strong">{connectorName(id)}</span>
            <span className="small muted grow">
              {connected.has(id) ? '' : 'not connected yet: connect it in Settings'}
            </span>
            <select
              className="row-select"
              aria-label={`${connectorName(id)} access`}
              value={draft.access[id] ?? ''}
              onChange={(e) => {
                const { [id]: _, ...rest } = draft.access;
                const level = e.target.value as Level | '';
                edit({ access: level ? { ...rest, [id]: level } : rest });
              }}
            >
              <option value="">No access</option>
              {LEVELS.filter((l) => l.id !== 'comment' || id === 'github').map((l) => (
                <option key={l.id} value={l.id}>
                  {l.label}
                </option>
              ))}
            </select>
          </div>
        ))}
      </section>

      <section className="card">
        <h2>Instructions</h2>
        {settings.promptFile && (
          <p className="small muted">
            From {sanitizeLine(settings.promptFile)}
            {settings.promptEditable
              ? '; a change is written there.'
              : ', which is outside the roles folder. Edit that file to change them.'}
          </p>
        )}
        <label className="field">
          <span className="sr-only">Instructions</span>
          <textarea
            className="prompt-edit"
            rows={14}
            value={draft.prompt}
            readOnly={settings.promptEditable === false}
            onChange={(e) => edit({ prompt: e.target.value })}
          />
        </label>
      </section>

      <section className="card" hidden={!role}>
        <h2>
          Set in the role file <span className="small muted normal">· read-only here</span>
        </h2>
        <dl className="facts">
          <dt>File</dt>
          <dd className="mono">
            {settings.file ? sanitizeLine(settings.file) : 'none yet: a change makes one'}
          </dd>
          <dt>Skills</dt>
          <dd>{settings.skills.map(sanitizeLine).join(', ') || 'none'}</dd>
          <dt>Files</dt>
          <dd>{settings.keepFiles ? 'saved on this computer' : 'deleted with the sandbox'}</dd>
        </dl>
        {settings.rules.map((r, i) => (
          <details key={i} className="file-view">
            <summary>Added for {r.repos.map(sanitizeLine).join(', ')}</summary>
            <pre className="setup-log mono small">{r.text}</pre>
          </details>
        ))}
      </section>

      {review && (
        <section
          className="card review"
          aria-label="Review the change"
          ref={(el) => el?.scrollIntoView({ block: 'nearest' })}
        >
          <h2>Review the change</h2>
          {review.diff ? <Diff text={review.diff} /> : <p className="small muted">No change.</p>}
          {review.errors.map((e, i) => (
            <div key={i} className="banner banner-error">
              Cannot apply: {sanitizeLine(e)}
            </div>
          ))}
          {review.warnings.map((w, i) => (
            <div key={i} className="banner banner-warn">
              ! {sanitizeLine(w)}
            </div>
          ))}
        </section>
      )}
      <div className="save-bar role-save">
        <span className={`dot ${changes ? 'dot-approval' : 'dot-off'}`} />
        <span className="small muted grow">
          {!role
            ? newId && !draft.prompt.trim()
              ? 'Write its instructions first.'
              : 'A new role is used by no one until you give it to an agent, under its Access.'
            : changes
              ? `${changes} ${changes === 1 ? 'change' : 'changes'} not saved`
              : 'Changes hold for new task agents; less access also for those that run.'}
        </span>
        <button
          type="button"
          className="btn"
          disabled={!!role && !changes}
          onClick={() => {
            if (!role) return onBack();
            setDraft(current);
            setReview(undefined);
          }}
        >
          {role ? 'Discard changes' : 'Cancel'}
        </button>
        {review ? (
          <button
            type="button"
            className="btn btn-primary"
            disabled={review.errors.length > 0 || !review.diff}
            onClick={() =>
              void act(
                () =>
                  call(method, {
                    roleId: target,
                    patch,
                    apply: true,
                    base: review.base,
                  }),
                role ? `Role ${role.id} saved` : `Role ${target} made`,
              ).then((done) => done?.applied && (role ? load() : onMade?.(target)))
            }
          >
            {role ? 'Apply' : 'Make the role'}
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-primary"
            disabled={!ready}
            onClick={() =>
              void act(() => call(method, { roleId: target, patch })).then((r) => r && setReview(r))
            }
          >
            {role ? 'Review changes' : 'Review'}
          </button>
        )}
      </div>
    </>
  );
}
