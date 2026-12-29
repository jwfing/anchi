import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import { connect as http2Connect, constants } from 'node:http2';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_CONNECTIONS, serveEgressRelay } from '../../daemon/src/egress-relay.ts';
import { startSandboxRelay } from '../src/relay.ts';

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

/** A stand-in proxy listener that hands each connection to `onSocket`. */
async function listener(onSocket: (s: Socket) => void): Promise<number> {
  const server: Server = createServer({ allowHalfOpen: true }, (s) => {
    s.on('error', () => {});
    onSocket(s);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => server.close());
  return (server.address() as { port: number }).port;
}

/** The two ends of one real byte channel, as the stdio of a remote command is. */
async function channel(): Promise<[Socket, Socket]> {
  let far!: (s: Socket) => void;
  const accepted = new Promise<Socket>((resolve) => (far = resolve));
  const port = await listener(far);
  const near = connect(port, '127.0.0.1');
  near.on('error', () => {});
  await new Promise((resolve) => near.once('connect', resolve));
  return [near, await accepted];
}

async function pair(port: number) {
  const [hostSide, sandboxSide] = await channel();
  const dir = mkdtempSync(join(tmpdir(), 'anchi-rl-'));
  const host = serveEgressRelay(hostSide, () =>
    connect({ port, host: '127.0.0.1', allowHalfOpen: true }),
  );
  const sandbox = await startSandboxRelay(sandboxSide, dir);
  await host.ready;
  cleanup.push(() => host.close());
  return { host, sandbox, path: join(dir, 'proxy.sock') };
}

function send(path: string, body: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = connect({ path, allowHalfOpen: true });
    const chunks: Buffer[] = [];
    socket.on('data', (c: Buffer) => chunks.push(c));
    socket.on('end', () => resolve(Buffer.concat(chunks)));
    socket.on('error', reject);
    socket.end(body);
  });
}

describe('egress relay', () => {
  it('carries concurrent connections both ways without mixing or cutting them', async () => {
    const { path } = await pair(await listener((s) => s.pipe(s)));
    const bodies = Array.from({ length: 24 }, (_, i) => randomBytes(i === 0 ? 20 << 20 : 70_000));
    const echoed = await Promise.all(bodies.map((b) => send(path, b)));
    for (const [i, b] of bodies.entries()) expect(echoed[i]!.equals(b)).toBe(true);
  });

  it('keeps a stalled connection from blocking the others', async () => {
    let first = true;
    const { path } = await pair(
      await listener((s) => {
        if (first) {
          first = false;
          s.pause();
        } else s.pipe(s);
      }),
    );
    const stalled = connect(path);
    stalled.on('error', () => {});
    cleanup.push(() => stalled.destroy());
    stalled.write(Buffer.alloc(4 << 20));
    await new Promise((r) => setTimeout(r, 50));
    expect((await send(path, Buffer.from('still moving'))).toString()).toBe('still moving');
  });

  it('closes every connection and removes the socket when the host ends the channel', async () => {
    const open: Socket[] = [];
    const { host, sandbox, path } = await pair(
      await listener((s) => {
        open.push(s);
        s.on('end', () => s.end()).resume();
      }),
    );
    const client = connect(path);
    client.on('error', () => {});
    client.write('x');
    await expect.poll(() => open.length).toBe(1);
    const ended = Promise.all([
      new Promise((r) => client.once('close', r)),
      new Promise((r) => open[0]!.once('close', r)),
    ]);
    host.close();
    await Promise.all([ended, host.closed, sandbox.closed]);
    expect(existsSync(path)).toBe(false);
  });

  it('takes a connector to its own service, and opens no other', async () => {
    const [hostSide, sandboxSide] = await channel();
    const dir = mkdtempSync(join(tmpdir(), 'anchi-rl-'));
    const says = async (text: string) => {
      const port = await listener((s) => s.resume().on('end', () => s.end(text)));
      return () => connect({ port, host: '127.0.0.1', allowHalfOpen: true });
    };
    const host = serveEgressRelay(
      hostSide,
      await says('proxy'),
      new Map([['slack', await says('slack')]]),
    );
    cleanup.push(() => host.close());
    // The sandbox's end asks for one the host did not register.
    await startSandboxRelay(sandboxSide, dir, ['slack', 'gmail']);
    await host.ready;
    const answer = (path: string) =>
      send(join(dir, path), Buffer.from('x')).then(String, () => 'refused');
    expect(await answer('proxy.sock')).toBe('proxy');
    expect(await answer('connectors/slack/api.sock')).toBe('slack');
    expect(['', 'refused']).toContain(await answer('connectors/gmail/api.sock'));
  });

  it('ignores a stream the sandbox cancels as it opens it', async () => {
    let connections = 0;
    const port = await listener((s) => {
      connections++;
      s.pipe(s);
    });
    const [hostSide, near] = await channel();
    const [far, evil] = await channel();
    // Between the two ends, so that a request and its reset reach the host in one read. The host's
    // end is a stream over two pipes, as in the daemon: on a plain socket the reset comes later.
    let held: Buffer[] | undefined;
    far.on('data', (d: Buffer) => (held ? held.push(d) : near.write(d)));
    near.pipe(far);
    const host = serveEgressRelay(
      Duplex.from({ readable: hostSide, writable: hostSide } as never),
      () => connect(port, '127.0.0.1'),
    );
    cleanup.push(() => host.close());
    const session = http2Connect('http://x', { createConnection: () => evil });
    session.on('error', () => {});
    await new Promise((resolve) => session.once('remoteSettings', resolve));
    for (const path of ['/proxy', '/service/none', '/other']) {
      held = [];
      const stream = session.request({ ':method': 'POST', ':path': path });
      stream.on('error', () => {});
      const closed = new Promise((resolve) => stream.once('close', resolve));
      stream.close(constants.NGHTTP2_CANCEL);
      await closed;
      // Time for both frames to arrive here.
      await new Promise((r) => setTimeout(r, 30));
      const both = Buffer.concat(held);
      held = undefined;
      near.write(both);
    }
    // The channel goes on, and nothing was opened for the cancelled ones.
    const stream = session.request({ ':method': 'POST', ':path': '/proxy' });
    const echoed = new Promise((resolve) => stream.once('data', (d: Buffer) => resolve(String(d))));
    stream.write('still here');
    expect(await echoed).toBe('still here');
    expect(connections).toBe(1);
  });

  it('refuses any stream but the proxy, and more connections than its limit', async () => {
    let connections = 0;
    const port = await listener(() => connections++);
    const [hostSide, evil] = await channel();
    const host = serveEgressRelay(hostSide, () => connect(port, '127.0.0.1'));
    cleanup.push(() => host.close());
    const session = http2Connect('http://x', { createConnection: () => evil });
    session.on('error', () => {});
    // Node 22 closes a refused stream without its status, Node 24 delivers it first.
    const accepted = (path: string, method = 'POST') =>
      new Promise<boolean>((resolve) => {
        const s = session.request({ ':method': method, ':path': path });
        s.on('response', (h) => resolve(h[':status'] === 200));
        s.on('error', () => resolve(false));
        s.on('close', () => resolve(false));
      });
    expect(await accepted('/control')).toBe(false);
    expect(await accepted('/proxy/../control')).toBe(false);
    expect(await accepted('/service/slack')).toBe(false);
    expect(await accepted('/proxy', 'GET')).toBe(false);
    expect(connections).toBe(0);
    for (let i = 0; i < MAX_CONNECTIONS + 20; i++) void accepted('/proxy');
    await expect.poll(() => connections).toBe(MAX_CONNECTIONS);
    await new Promise((r) => setTimeout(r, 100));
    expect(connections).toBe(MAX_CONNECTIONS);
  });

  it('ends on bytes that are not the protocol, and reports a sandbox that never got ready', async () => {
    const [hostSide, evil] = await channel();
    const host = serveEgressRelay(hostSide, () => connect(1, '127.0.0.1'));
    evil.on('error', () => {});
    evil.write('GET / HTTP/1.1\r\n\r\n');
    await host.closed;
    await expect(host.ready).rejects.toThrow('RELAY_CLOSED');
  });
});
