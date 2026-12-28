import { describe, expect, it, vi } from 'vitest';
import { LOCAL_UPGRADE, Upgrade } from '../src/main/upgrade.ts';
import type { ServerState } from '../src/shared.ts';

function setup(over: { install?: string; version?: string; latest?: string | null } = {}) {
  let current = true;
  const daemon = { cells: 0, version: over.version ?? '0.4.3', install: over.install ?? 'release' };
  const tasks: Record<string, unknown[]> = { running: [], queued: [] };
  const setupStatus = {
    installed: true,
    guestOutdated: true,
    preparedRuntimes: ['claude-code'],
  };
  let state: ServerState = {
    status: 'connected',
    version: daemon.version,
    install: 'release',
  };
  const read = vi.fn(async (method: string, params?: unknown) => {
    if (method === 'daemon.status') return { ...daemon };
    if (method === 'tasks.search') return tasks[(params as { status: string }).status];
    if (method === 'setup.status') return setupStatus;
    if (method === 'setup.prepare') return setupStatus;
    throw new Error(`unexpected ${method}`);
  });
  const confirm = vi.fn(async () => true);
  const run = vi.fn(async () => {
    daemon.version = '0.4.4';
  });
  const reconnect = vi.fn(async () => {
    state = { ...state, version: daemon.version };
  });
  const flow = new Upgrade({
    state: () => state,
    latest: () => (over.latest === undefined ? '0.4.4' : over.latest),
    lease: () => ({
      read,
      check: () => {
        if (!current) throw new Error('the connection to the daemon changed');
      },
    }),
    confirm,
    run,
    reconnect,
    wait: async (ready) => {
      if (!ready(state)) throw new Error('the upgraded daemon did not come back');
      return state;
    },
    changed: () => {},
  });
  return {
    flow,
    read,
    confirm,
    run,
    daemon,
    tasks,
    setupStatus,
    invalidate: () => {
      current = false;
    },
  };
}

describe('upgrades', () => {
  it('offers the latest release only to a connected daemon that is behind it', () => {
    const { flow } = setup();
    const base: ServerState = { status: 'connected', version: '0.4.3' };
    expect(flow.newer(base)).toBe('0.4.4');
    expect(flow.newer({ ...base, version: '0.4.4' })).toBeUndefined();
    expect(flow.newer({ ...base, version: '0.5.0' })).toBeUndefined();
    expect(flow.newer({ ...base, status: 'error' })).toBeUndefined();
    expect(flow.newer({ ...base, version: undefined })).toBeUndefined();
    expect(setup({ latest: null }).flow.newer(base)).toBeUndefined();
  });

  it('refuses a source checkout and a daemon already on the latest release', async () => {
    const source = setup({ install: 'source' });
    await expect(source.flow.upgrade()).rejects.toThrow(/source checkout/);
    const latest = setup({ version: '0.4.4' });
    await expect(latest.flow.upgrade()).rejects.toThrow(/already the latest/);
    for (const s of [source, latest]) {
      expect(s.confirm).not.toHaveBeenCalled();
      expect(s.run).not.toHaveBeenCalled();
    }
  });

  it('refuses while a cell runs or a task is running or queued', async () => {
    for (const busy of ['cells', 'running', 'queued'] as const) {
      const s = setup();
      if (busy === 'cells') s.daemon.cells = 1;
      else s.tasks[busy] = [{ id: 't-1' }];
      await expect(s.flow.upgrade()).rejects.toThrow(/Tasks are running/);
      expect(s.confirm).not.toHaveBeenCalled();
      expect(s.run).not.toHaveBeenCalled();
    }
  });

  it('checks again after the dialog: a task that started meanwhile stops the upgrade', async () => {
    const s = setup();
    s.confirm.mockImplementation(async () => {
      s.tasks.running = [{ id: 't-2' }];
      return true;
    });
    await expect(s.flow.upgrade()).rejects.toThrow(/Tasks are running/);
    expect(s.run).not.toHaveBeenCalled();
    expect(s.flow.busy).toBe(false);
  });

  it('does nothing when the dialog is cancelled or the connection changed', async () => {
    const cancelled = setup();
    cancelled.confirm.mockResolvedValue(false);
    expect(await cancelled.flow.upgrade()).toBe(false);
    const changed = setup();
    changed.confirm.mockImplementation(async () => {
      changed.invalidate();
      return true;
    });
    await expect(changed.flow.upgrade()).rejects.toThrow(/connection to the daemon changed/);
    for (const s of [cancelled, changed]) expect(s.run).not.toHaveBeenCalled();
  });

  it('upgrades, waits for the new version and updates outdated VM components', async () => {
    const s = setup();
    expect(await s.flow.upgrade()).toBe(true);
    expect(s.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Upgrade Anchi to 0.4.4?', button: 'Upgrade' }),
    );
    expect(s.run).toHaveBeenCalledOnce();
    expect(s.read).toHaveBeenCalledWith('setup.prepare', { runtime: 'claude-code', confirm: true });
    expect(s.flow.busy).toBe(false);
  });

  it('leaves a VM that was never prepared alone, and fails if the old daemon came back', async () => {
    const fresh = setup();
    fresh.setupStatus.installed = false;
    expect(await fresh.flow.upgrade()).toBe(true);
    expect(fresh.read).not.toHaveBeenCalledWith('setup.prepare', expect.anything());
    const stale = setup();
    stale.run.mockResolvedValue(undefined);
    await expect(stale.flow.upgrade()).rejects.toThrow(/did not come back/);
    expect(stale.read).not.toHaveBeenCalledWith('setup.prepare', expect.anything());
  });

  it('runs one upgrade at a time', async () => {
    const s = setup();
    let finish = () => {};
    s.run.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = () => {
            s.daemon.version = '0.4.4';
            resolve();
          };
        }),
    );
    const first = s.flow.upgrade();
    await vi.waitFor(() => expect(s.run).toHaveBeenCalled());
    expect(s.flow.busy).toBe(true);
    await expect(s.flow.upgrade()).rejects.toThrow(/already running/);
    finish();
    await first;
  });
});

describe('upgrade scripts', () => {
  it('takes the local CLI as an argument, never as script text', () => {
    expect(LOCAL_UPGRADE).toContain('anchi=$1');
    expect(LOCAL_UPGRADE).toMatch(/^set -eu/);
    // Login startup is rewritten only where it was installed.
    expect(LOCAL_UPGRADE).toMatch(/if \[ -f .*dev\.anchi\.daemon\.plist/);
  });
});
