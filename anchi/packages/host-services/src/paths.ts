import { join } from 'node:path';

/**
 * Where the host services keep everything, under the daemon's `~/.anchi/host`: state/auth
 * (the vault), state/ca (the proxy's CA), state/run (control.sock, control.token),
 * state/egress/settings.json, audit.jsonl and ca-bundle.pem. The daemon and the process agree
 * through this one function.
 */
export interface HostServicesPaths {
  root: string;
  state: string;
  auth: string;
  ca: string;
  run: string;
  control: string;
  token: string;
  /** The sandboxes' proxy sockets, one per registered sandbox. */
  sandboxes: string;
  /** The homes of task sandboxes, one gzipped tar per task; the daemon writes them. */
  homes: string;
  settings: string;
  /** The authorization mode of each connector the services process works itself. */
  serviceModes: string;
  /** The ids of the writes those connectors were asked for. */
  serviceWrites: string;
  audit: string;
  bundle: string;
  caCert: string;
}

export function hostServicesPaths(root: string): HostServicesPaths {
  const state = join(root, 'state');
  return {
    root,
    state,
    auth: join(state, 'auth'),
    ca: join(state, 'ca'),
    run: join(state, 'run'),
    control: join(state, 'run/control.sock'),
    token: join(state, 'run/control.token'),
    sandboxes: join(state, 'run/sb'),
    homes: join(root, 'homes'),
    settings: join(state, 'egress/settings.json'),
    serviceModes: join(state, 'egress/services.json'),
    serviceWrites: join(state, 'egress/writes.sqlite3'),
    audit: join(root, 'audit.jsonl'),
    bundle: join(root, 'ca-bundle.pem'),
    caCert: join(state, 'ca/ca.pem'),
  };
}
