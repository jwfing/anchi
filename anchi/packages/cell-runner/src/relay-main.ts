// Runs on a remote sandbox machine, beside the agent's container: node relay.mjs <directory>.
import { Duplex, type Readable, type Writable } from 'node:stream';
import { startSandboxRelay } from './relay.ts';

const dir = process.argv[2];
if (!dir?.startsWith('/')) {
  console.error('usage: relay.mjs <absolute directory for proxy.sock>');
  process.exit(2);
}
const relay = await startSandboxRelay(
  Duplex.from({
    readable: process.stdin as Readable,
    writable: process.stdout as Writable,
  } as unknown as Iterable<unknown>),
  dir,
);
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const)
  process.on(signal, () => relay.close());
await relay.closed;
process.exit(0);
