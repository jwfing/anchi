import { afterEach, describe, expect, it, vi } from 'vitest';
import { Connection, type Wire } from '../src/main/connection.ts';

function wire(daemon?: unknown) {
  const listeners = new Map<string, (params: unknown) => void>();
  let closed = () => {};
  const it: Wire = {
    daemon: daemon as Wire['daemon'],
    read: vi.fn(async () => null),
    on: (name, listener) => void listeners.set(name, listener),
    onClose: (listener) => {
      closed = listener;
    },
    close: vi.fn(() => closed()),
  };
  return {
    wire: it,
    drop: () => closed(),
    emit: (name: string, params: unknown) => listeners.get(name)?.(params),
  };
}

describe('the connection to the daemon', () => {
  const open_: Connection[] = [];
  afterEach(() => {
    open_.splice(0).forEach((c) => c.close());
    vi.useRealTimers();
  });
  function setup(...wires: (Wire | Error)[]) {
    const notify = vi.fn();
    const open = vi.fn(async () => {
      const next = wires.length > 1 ? wires.shift()! : wires[0]!;
      if (next instanceof Error) throw next;
      return next;
    });
    const connection = new Connection({ open, changed: () => {}, notify });
    open_.push(connection);
    return { connection, open, notify };
  }

  it('refuses calls while it is not open, and methods the app may not call', async () => {
    const { wire: w } = wire();
    const { connection } = setup(w);
    await expect(connection.call('agents.list', {}, async () => true)).rejects.toThrow(
      'not connected',
    );
    await connection.connect();
    await expect(connection.call('team.run', {}, async () => true)).rejects.toThrow(
      /does not call/,
    );
    expect(w.read).not.toHaveBeenCalled();
  });

  it('never sends a confirmed write over a connection opened since the dialog', async () => {
    const [a, b] = [wire(), wire()];
    const { connection } = setup(a.wire, b.wire);
    await connection.connect();
    await expect(
      connection.call('setup.prepare', { runtime: 'codex', confirm: true }, async () => {
        await connection.connect();
        return true;
      }),
    ).rejects.toThrow(/connection to the daemon changed/);
    expect(a.wire.read).toHaveBeenCalledExactlyOnceWith('setup.status', {});
    expect(b.wire.read).not.toHaveBeenCalled();
  });

  it('keeps native picker writes pinned to their connection', async () => {
    const [a, b] = [wire(), wire()];
    const { connection } = setup(a.wire, b.wire);
    await connection.connect();
    const picked = connection.lease();
    await connection.connect();
    expect(() => picked.read('skills.add', { source: '/chosen/folder' })).toThrow(/changed/);
    expect(() => picked.check()).toThrow(/changed/);
    expect(b.wire.read).not.toHaveBeenCalled();
  });

  it('passes notifications on, but none of a connection that was replaced', async () => {
    const [a, b] = [wire(), wire()];
    const { connection, notify } = setup(a.wire, b.wire);
    await connection.connect();
    a.emit('agents', { agents: [] });
    expect(notify).toHaveBeenCalledExactlyOnceWith('agents', { agents: [] });
    await connection.connect();
    a.emit('agents', { agents: ['stale'] });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(a.wire.close).toHaveBeenCalled();
  });

  it('opens again by itself after a failure and after the daemon went away', async () => {
    vi.useFakeTimers();
    const w = wire();
    const { connection, open } = setup(new Error('no daemon'), w.wire);
    await connection.connect();
    expect(connection.state).toEqual({ status: 'error', error: 'no daemon' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(connection.state.status).toBe('connected');
    w.drop();
    expect(connection.state.status).toBe('error');
    await vi.advanceTimersByTimeAsync(3000);
    expect(connection.state.status).toBe('connected');
    expect(open).toHaveBeenCalledTimes(3);
  });

  it('discards a slow connection that finishes after the app closed it', async () => {
    const late = wire();
    let finish: (w: Wire) => void = () => {};
    const connection = new Connection({
      open: () => new Promise((resolve) => (finish = resolve)),
      changed: () => {},
      notify: () => {},
    });
    const opening = connection.connect();
    connection.close();
    finish(late.wire);
    await opening;
    expect(late.wire.close).toHaveBeenCalledOnce();
    expect(() => connection.lease()).toThrow(/not connected/);
  });

  it('records the daemon version and install kind, and ignores malformed ones', async () => {
    const good = setup(wire({ version: '0.4.4', install: 'release' }).wire).connection;
    await good.connect();
    expect(good.state).toEqual({ status: 'connected', version: '0.4.4', install: 'release' });
    const bad = setup(wire({ version: '0.4.4\u001b[31m', install: 'other' }).wire).connection;
    await bad.connect();
    expect(bad.state).toEqual({ status: 'connected' });
  });
});
