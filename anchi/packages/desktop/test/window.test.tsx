import type { AgentSummary, TaskRow } from '@anchi/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Sidebar, TeamList, type View } from '../src/renderer/App.tsx';
import type { ServerState } from '../src/shared.ts';
import { call, message } from '../src/renderer/api.ts';
import { EMPTY_MODEL, type Model, reduce } from '../src/renderer/model.ts';
import { attention, attentionCount } from '../src/renderer/views/NeedsYou.tsx';
import { startChecklist } from '../src/renderer/views/Starting.tsx';

const agent: AgentSummary = {
  id: 'dev',
  name: 'Developer',
  connectors: [],
  status: 'idle',
  running: 0,
  queued: 0,
  maxTasks: 1,
  file: 'dev.yaml',
};
const task: TaskRow = {
  id: 'same',
  agentId: 'dev',
  trigger: 'user',
  title: 'local work',
  status: 'done',
  resumeId: null,
  createdAt: 1,
  startedAt: 1,
  finishedAt: 2,
  result: null,
  links: [],
  parentId: null,
  rootId: 'same',
  depth: 0,
  turns: 1,
  inputTokens: 1,
  outputTokens: 2,
};

const local: ServerState = { status: 'connected' };
const sidebar = (
  model: Partial<Model>,
  server = local,
  view: View = { kind: 'inbox' },
  waiting = 1,
) =>
  renderToStaticMarkup(
    <Sidebar
      model={{ ...EMPTY_MODEL, agents: [agent], ...model }}
      server={server}
      view={view}
      waiting={waiting}
      setView={() => {}}
    />,
  );

describe('the agent list', () => {
  afterEach(() => vi.unstubAllGlobals());

  const list = (model: Partial<Model>, view: View = { kind: 'usage' }, showAll = false) =>
    renderToStaticMarkup(
      <TeamList
        model={{ ...EMPTY_MODEL, agents: [agent], ...model }}
        server={local}
        view={view}
        setView={() => {}}
        showAll={showAll}
      />,
    );

  it('always lists the agents of the user', () => {
    const out = list({ tasks: { same: task } });
    expect(out).toContain('aria-label="@dev"');
    expect(out).toContain('AGENTS · 1');
    expect(out).not.toContain('Show all');
    expect(list({ agents: [] })).toContain('No agents yet.');
  });

  describe('task agents', () => {
    const lead = { ...agent, id: 'lead', name: 'lead' };
    const role = { ...agent, id: 'builder-role', name: 'builder-role', role: true };
    const far = {
      ...role,
      id: 'far-role',
      name: 'far-role',
      remoteTasks: ['a', 'b', 'c', 'd'],
    };
    const root = { ...task, id: 'root', rootId: 'root', agentId: 'lead', title: 'the job' };
    const child = (id: string, agentId: string, extra: Partial<TaskRow> = {}): TaskRow => ({
      ...task,
      id,
      agentId,
      rootId: 'root',
      parentId: 'root',
      status: 'running',
      ...extra,
    });
    const team = (tasks: TaskRow[], extra: Partial<Model> = {}) => ({
      agents: [lead, role, far],
      tasks: Object.fromEntries([root, ...tasks].map((t) => [t.id, t])),
      ...extra,
    });

    it('are listed by task, local and cloud apart, with the job they belong to', () => {
      const out = list(
        team([
          child('a', 'builder-role'),
          child('b', 'far-role'),
          child('c', 'far-role', { status: 'queued', createdAt: 2 }),
          child('d', 'far-role', { status: 'done' }),
        ]),
      );
      expect(out).toContain('AGENTS · 1');
      expect(out).toContain('LOCAL TASKS · 1');
      expect(out).toContain('CLOUD TASKS · 2');
      expect(out.indexOf('task a')).toBeLessThan(out.indexOf('CLOUD TASKS'));
      expect(out.indexOf('task b')).toBeGreaterThan(out.indexOf('CLOUD TASKS'));
      expect(out).toContain('@lead: the job');
      expect(out).toContain('Queued · @lead: the job');
      expect(out).not.toContain('task d');
      expect(out).not.toContain('aria-label="@far-role"');
    });

    it('of one role are listed where each of them runs', () => {
      const out = list(
        team([child('x', 'far-role'), child('b', 'far-role')], { agents: [lead, far] }),
      );
      expect(out).toContain('LOCAL TASKS · 1');
      expect(out).toContain('CLOUD TASKS · 1');
      expect(out.indexOf('task x')).toBeLessThan(out.indexOf('CLOUD TASKS'));
      expect(out.indexOf('task b')).toBeGreaterThan(out.indexOf('CLOUD TASKS'));
    });

    it('leave the list when they are done, and are found again under Show all', () => {
      const done = team([child('a', 'builder-role', { status: 'done' })]);
      const out = list(done);
      expect(out).not.toContain('TASKS');
      expect(out).not.toContain('builder-role');
      expect(out).toContain('Show all (3)');
      expect(list(done, { kind: 'usage' }, true)).toContain('aria-label="@builder-role"');
      // The one that is open stays.
      expect(list(done, { kind: 'agent', agentId: 'builder-role', taskId: 'a' })).toContain(
        'aria-label="@builder-role"',
      );
    });

    it('come first when they need you, also when their task has ended', () => {
      const out = list(
        team(
          [
            child('a', 'far-role'),
            child('b', 'far-role', { createdAt: 5 }),
            child('c', 'far-role', { createdAt: 9, status: 'failed' }),
          ],
          {
            agents: [lead, { ...far, kept: ['c'] }],
            approvals: [{ agent: 'far-role', task: 'b' } as never],
          },
        ),
      );
      const at = ['c', 'b', 'a'].map((id) => out.indexOf(`task ${id}"`));
      expect(at).toEqual([...at].sort((x, y) => x - y));
      expect(at[0]).toBeGreaterThan(0);
      expect(out).toContain('Still billed: sandbox not removed · @lead: the job');
      expect(out).toContain('Waiting for your approval');
    });

    it('mark only the open task', () => {
      const out = list(team([child('a', 'far-role'), child('b', 'far-role')]), {
        kind: 'agent',
        agentId: 'far-role',
        taskId: 'b',
      });
      expect(out.match(/aria-current="true"/g)).toHaveLength(1);
    });
  });

  it('names no machine: the window has one daemon', async () => {
    const transport = vi.fn(async () => null);
    vi.stubGlobal('window', { anchi: { call: transport } });
    await call('setup.status');
    await call('approvals.decide', { id: 'same', allow: false });
    expect(transport.mock.calls).toEqual([
      ['setup.status', {}],
      ['approvals.decide', { id: 'same', allow: false }],
    ]);
  });
});

describe('the sidebar', () => {
  it('says what protects the agents, and what waits', () => {
    const out = sidebar({}, local, { kind: 'usage' }, 2);
    expect(out).toContain('AGENTS · 1');
    expect(out).toContain('>Protected<');
    expect(out).toContain('This computer · 1 agent');
    expect(out).toContain('aria-label="Needs you, 2 waiting"');
    expect(out).toContain('aria-label="Usage" aria-current="page"');
  });

  it('keeps the agents it knew while the daemon is away, and says so', () => {
    const away = { status: 'error' as const, error: 'gone' };
    const out = sidebar({}, away);
    expect(out).toContain('dot dot-error');
    expect(out).toContain('>Not connected<');
    expect(out).toContain('Offline · last known state');
    expect(sidebar({ agents: [] }, away)).toContain('Agents appear when');
    expect(sidebar({}, { status: 'connecting' })).toContain('>Starting<');
  });
});

describe('needs you', () => {
  const approval = (id: string, createdAt: number) =>
    ({ id, agent: 'dev', task: 't', createdAt, timeout: 600 }) as never;
  const locked = {
    vm: 'running',
    installed: true,
    vaultUnlocked: false,
    vaultKeyPresent: true,
  } as never;

  it('gathers held writes, oldest first', () => {
    const model = { ...EMPTY_MODEL, approvals: [approval('late', 20), approval('early', 10)] };
    const found = attention(model, local, null);
    expect(found.approvals.map((a) => a.id)).toEqual(['early', 'late']);
    expect(attentionCount(found)).toBe(2);
  });

  it('adds cloud sandboxes that are left and an AWS login that has ended', () => {
    const dev = { id: 'dev', kept: ['far', 'near'], remoteTasks: ['far', 'runs'] };
    const setup = {
      vm: 'running',
      placement: 'host',
      vaultUnlocked: true,
      vaultKeyPresent: true,
      installed: true,
      connectors: [
        { id: 'aws', loginEnded: { profile: 'work', command: 'aws sso login --profile work' } },
      ],
    };
    const model = {
      ...EMPTY_MODEL,
      setup: setup as never,
      agents: [dev as never],
      tasks: { far: { id: 'far', title: 'The change' } as never },
    };
    const found = attention(model, local, null);
    expect(found.notices).toMatchObject([
      { kind: 'aws', profile: 'work', command: 'aws sso login --profile work' },
      { kind: 'sandbox', agent: 'dev', task: 'far', title: 'The change' },
    ]);
    // What the daemon last said does not hold while it is away.
    const away = attention(model, { status: 'connecting' }, null);
    expect(away.notices).toEqual([]);
  });

  it('adds a place whose login has ended, and no other problem of a place', () => {
    const place = { default: true, agents: [], problem: 'x' };
    const places = [
      { ...place, place: 'local' as const, backend: 'sbx' as const, signedOut: true as const },
      { ...place, place: 'remote' as const, backend: 'instabox' as const },
    ];
    const model = { ...EMPTY_MODEL, places };
    expect(attention(model, local, null).notices).toEqual([
      { kind: 'signin', place: 'local', backend: 'sbx' },
    ]);
    expect(attention(model, { status: 'connecting' }, null).notices).toEqual([]);
  });

  it('adds a locked vault, a daemon that does not answer, and what can be upgraded', () => {
    const update = { currentVersion: '1.0.0', version: '9.9.9', url: 'https://example.com' };
    const kinds = (server: ServerState, model: Partial<Model> = {}) =>
      attention({ ...EMPTY_MODEL, ...model }, server, update).notices.map((n) => n.kind);
    expect(kinds(local, { setup: locked })).toEqual(['vault', 'update']);
    expect(kinds({ status: 'error', error: 'no socket' }, { setup: locked })).toEqual([
      'connection',
      'update',
    ]);
    // Upgrading the service brings the app along; a source checkout is upgraded by hand.
    const behind = { ...local, newer: '9.9.9' };
    expect(kinds({ ...behind, install: 'release' })).toEqual(['upgrade']);
    expect(kinds({ ...behind, install: 'release', upgrading: true })).toEqual([]);
    expect(kinds({ ...behind, install: 'source' })).toEqual(['update']);
  });

  it('says the vault is locked in the sidebar, in place of protected', () => {
    const out = sidebar({ setup: locked });
    expect(out).toContain('>Vault locked<');
    expect(out).not.toContain('>Protected<');
    expect(out).toContain('aria-label="Needs you, 1 waiting" aria-current="page"');
  });
});

describe('starting', () => {
  const ready = { vm: 'running', installed: true, vaultUnlocked: true } as never;
  const states = (...args: Parameters<typeof startChecklist>) =>
    startChecklist(...args).map((c) => `${c.id}:${c.state}`);

  it('waits for everything below the part that is not up yet', () => {
    expect(states({ status: 'connecting' }, undefined, 0)).toEqual([
      'service:now',
      'room:wait',
      'vault:wait',
      'agents:wait',
    ]);
    expect(states({ status: 'connected' }, undefined, 2)).toEqual([
      'service:done',
      'room:now',
      'vault:wait',
      'agents:done',
    ]);
    expect(states({ status: 'connected' }, ready, 2)).toEqual([
      'service:done',
      'room:done',
      'vault:done',
      'agents:done',
    ]);
  });

  it('says which part failed: the service, a stopped secure room, or a locked vault', () => {
    expect(states({ status: 'error' }, ready, 2)[0]).toBe('service:fail');
    const stopped = { vm: 'stopped', installed: true, vaultUnlocked: true } as never;
    expect(states({ status: 'connected' }, stopped, 1).slice(1, 3)).toEqual([
      'room:fail',
      'vault:wait',
    ]);
    expect(startChecklist({ status: 'connected' }, stopped, 1)[1]!.status).toBe('Stopped');
    const locked = { vm: 'running', installed: true, vaultUnlocked: false } as never;
    expect(states({ status: 'connected' }, locked, 1).slice(1, 3)).toEqual([
      'room:done',
      'vault:fail',
    ]);
  });
});

describe('secure room notices', () => {
  const kinds = (setup: object) =>
    attention({ ...EMPTY_MODEL, setup: setup as never }, local, null).notices.map((n) =>
      n.kind === 'room' ? `room:${n.outdated ? 'outdated' : 'stopped'}` : n.kind,
    );

  it('asks to start a stopped secure room or update an outdated one, before the vault', () => {
    expect(kinds({ vm: 'stopped', installed: true, vaultUnlocked: false })).toEqual([
      'room:stopped',
    ]);
    // A stopped VM cannot report what is installed in it.
    expect(kinds({ vm: 'stopped', installed: false, vaultUnlocked: false })).toEqual([
      'room:stopped',
    ]);
    expect(
      kinds({ vm: 'running', installed: true, guestOutdated: true, vaultUnlocked: false }),
    ).toEqual(['room:outdated']);
  });

  it('says in the sidebar that the secure room is stopped, not that agents are protected', () => {
    const out = sidebar({
      setup: { vm: 'stopped', installed: false, vaultUnlocked: false } as never,
    });
    expect(out).toContain('>Secure room stopped<');
    expect(out).not.toContain('>Protected<');
  });

  it('speaks of services, not of a room, on this computer', () => {
    const setup = { placement: 'host', vm: 'stopped', installed: true, vaultUnlocked: false };
    const model = { ...EMPTY_MODEL, agents: [agent], setup: setup as never };
    expect(attention(model, local, null).notices).toMatchObject([{ kind: 'room', host: true }]);
    const checks = startChecklist({ status: 'connected' } as never, setup as never, 1);
    expect(checks[1]).toMatchObject({ title: 'Anchi’s services', status: 'Stopped' });
    const out = sidebar(model);
    expect(out).toContain('>Services stopped<');
    expect(out).not.toMatch(/secure room/i);
  });

  it('leaves Anchi that was never set up to the guide', () => {
    expect(kinds({ vm: 'missing', installed: false, vaultUnlocked: false })).toEqual([]);
  });
});

it('says the services are not running instead of passing on a command to run', () => {
  const raw =
    "Error invoking remote method 'anchi:call': Error: GUEST_UNAVAILABLE: sudo: a password is required";
  expect(message(new Error(raw))).toBe(
    'Anchi’s services are not running, so this cannot be read or changed now. Start them from Needs you.',
  );
  expect(message(new Error("Error invoking remote method 'anchi:call': Error: cancelled"))).toBe(
    'cancelled',
  );
});
