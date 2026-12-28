// Runs on a remote sandbox machine, beside the agent's container: node relay.mjs <directory> [connector…].
// With ANCHI_DIRECT, a directory with cert.pem, key.pem and ca.pem, what the proxy allows skips it
// (direct.ts), git fetches with the placeholder in ANCHI_GITHUB_READ when there is one.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Duplex, type Readable, type Writable } from 'node:stream';
import { startSandboxRelay } from './relay.ts';

const [dir, ...services] = process.argv.slice(2);
if (!dir?.startsWith('/') || !services.every((id) => /^[a-z]{1,20}$/.test(id))) {
  console.error('usage: relay.mjs <absolute directory for proxy.sock> [connector…]');
  process.exit(2);
}
const direct = process.env.ANCHI_DIRECT;
const pem = (name: string) => readFileSync(join(direct!, `${name}.pem`), 'utf8');
const relay = await startSandboxRelay(
  Duplex.from({
    readable: process.stdin as Readable,
    writable: process.stdout as Writable,
  } as unknown as Iterable<unknown>),
  dir,
  services,
  direct
    ? {
        cert: pem('cert'),
        key: pem('key'),
        proxyCa: pem('ca'),
        token: process.env.ANCHI_GITHUB_READ,
      }
    : undefined,
);
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const)
  process.on(signal, () => relay.close());
await relay.closed;
process.exit(0);
