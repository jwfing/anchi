import type { DaemonStatus, Notifications } from '@anchi/protocol';
import type { ServerState } from '../shared.ts';
import { guardedCall, NOTIFICATIONS, type Confirmation, type Read } from './bridge.ts';

/** One open connection to the daemon. */
export interface Wire {
  read: Read;
  /** What the daemon said about itself when the connection opened (absent for older daemons). */
  daemon?: Partial<DaemonStatus>;
  on(name: keyof Notifications, listener: (params: unknown) => void): void;
  onClose(listener: () => void): void;
  close(): void;
}

const CHANGED = 'the connection to the daemon changed; review the action again';

/** The app's connection to the daemon on this computer, opened again whenever it closes. */
export class Connection {
  private current: ServerState = { status: 'connecting' };
  private generation = 0;
  private wire?: Wire;
  private retry?: ReturnType<typeof setTimeout>;

  constructor(
    private opts: {
      open(): Promise<Wire>;
      changed(state: ServerState): void;
      notify(name: keyof Notifications, params: unknown): void;
    },
  ) {}

  get state(): ServerState {
    return this.current;
  }

  private set(state: ServerState) {
    this.current = state;
    this.opts.changed(state);
  }

  private stop() {
    this.generation++;
    clearTimeout(this.retry);
    const wire = this.wire;
    this.wire = undefined;
    wire?.close();
  }

  /** Opens the connection, or opens it again; what was reviewed over the old one is refused. */
  async connect(): Promise<void> {
    this.stop();
    const generation = this.generation;
    const live = () => generation === this.generation;
    this.set({ status: 'connecting' });
    const failed = (error: string, delay: number) => {
      if (!live()) return;
      this.wire = undefined;
      this.set({ ...this.current, status: 'error', error });
      this.retry = setTimeout(() => void this.connect(), delay);
    };
    let wire: Wire;
    try {
      wire = await this.opts.open();
    } catch (err) {
      failed(err instanceof Error ? err.message : 'connection failed', 5000);
      return;
    }
    if (!live()) {
      wire.close();
      return;
    }
    this.wire = wire;
    for (const name of NOTIFICATIONS) {
      wire.on(name, (params) => {
        if (live() && this.wire === wire) this.opts.notify(name, params);
      });
    }
    wire.onClose(() => failed('connection to the daemon closed', 3000));
    // Version and install kind decide whether the app offers an upgrade; an older daemon omits them.
    const { daemon } = wire;
    this.set({
      status: 'connected',
      ...(typeof daemon?.version === 'string' && /^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(daemon.version)
        ? { version: daemon.version }
        : {}),
      ...(daemon?.install === 'release' || daemon?.install === 'source'
        ? { install: daemon.install }
        : {}),
    });
  }

  /** Pins native dialogs and confirmations to the connection on which they started. */
  lease(): { read: Read; check(): void } {
    const { wire, generation } = this;
    if (!wire || this.current.status !== 'connected')
      throw new Error('not connected to the daemon');
    const check = () => {
      if (generation !== this.generation || wire !== this.wire) throw new Error(CHANGED);
    };
    return {
      check,
      read: (method, params) => {
        check();
        return wire.read(method, params);
      },
    };
  }

  async call(method: unknown, params: unknown, confirm: (q: Confirmation) => Promise<boolean>) {
    return guardedCall(method, params, this.lease().read, confirm);
  }

  close() {
    this.stop();
  }
}
