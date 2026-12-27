// Runs on a remote sandbox machine, beside the agent's container: node relay.mjs <directory> [connector…].
import { Duplex, type Readable, type Writable } from 'node:stream';
import { startSandboxRelay } from './relay.ts';

const [dir, ...services] = process.argv.slice(2);
if (!dir?.startsWith('/') || !services.every((id) => /^[a-z]{1,20}$/.test(id))) {
  console.error('usage: relay.mjs <absolute directory for proxy.sock> [connector…]');
  process.exit(2);
}
const relay = await startSandboxRelay(
  Duplex.from({
    readable: process.stdin as Readable,
    writable: process.stdout as Writable,
  } as unknown as Iterable<unknown>),
  dir,
  services,
);
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const)
  process.on(signal, () => relay.close());
await relay.closed;
process.exit(0);
