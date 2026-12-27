import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { connect as http2Connect, constants } from 'node:http2';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import type { Duplex } from 'node:stream';

/**
 * Sandbox end of the egress relay. A sandbox on another machine has no route to the host's
 * proxy, only the stdio of one command the daemon started there. This end serves the proxy
 * socket a cell expects and carries every connection to it as one HTTP/2 stream over that
 * stdio; the host end (daemon/src/egress-relay.ts) connects each stream to the proxy.
 *
 * It holds no credential and decides nothing. When the channel ends the sockets go with it, so
 * a container whose only way out is this directory has none left.
 */

/** Per stream and per channel: 100 ms away, 64 KiB (the default) would cap at 640 KB/s. */
export const RELAY_WINDOW = 8 * 1024 * 1024;
export const RELAY_PROXY = '/proxy';
export const RELAY_READY = '/ready';

export interface SandboxRelay {
  /** Resolves when the channel has ended and the sockets are gone. */
  closed: Promise<void>;
  close(): void;
}

export async function startSandboxRelay(channel: Duplex, dir: string): Promise<SandboxRelay> {
  const path = join(dir, 'proxy.sock');
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
  rmSync(path, { force: true });
  const session = http2Connect('http://anchi-relay', {
    createConnection: () => channel,
    settings: { initialWindowSize: RELAY_WINDOW, enablePush: false },
  });
  session.once('connect', () => session.setLocalWindowSize(RELAY_WINDOW * 2));
  const sockets = new Set<Socket>();
  // Half-open: a client that finished sending still reads its answer.
  const server: Server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    if (session.closed || session.destroyed) return void socket.destroy();
    const stream = session.request({ ':method': 'POST', ':path': RELAY_PROXY });
    stream.on('response', (headers) => {
      if (headers[':status'] !== 200) socket.destroy();
    });
    stream.on('error', () => socket.destroy());
    // A clean end still has bytes to flush to the client; anything else cuts the connection.
    stream.on('close', () => {
      if (stream.readableEnded && !stream.rstCode) socket.destroySoon();
      else socket.destroy();
    });
    socket.on('close', (failed) => {
      if (failed || !socket.readableEnded) stream.close(constants.NGHTTP2_CANCEL);
    });
    socket.pipe(stream).pipe(socket);
  });
  const closed = new Promise<void>((resolve) => {
    session.on('error', () => session.destroy());
    for (const event of ['end', 'close', 'error']) channel.on(event, () => session.destroy());
    session.once('close', () => {
      channel.destroy();
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
      rmSync(path, { force: true });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, resolve);
  });
  // The container's agent user is not this process's user; the directory is what limits access.
  chmodSync(path, 0o666);
  const ready = session.request({ ':method': 'POST', ':path': RELAY_READY }, { endStream: true });
  ready.on('error', () => {});
  ready.resume();
  return { closed, close: () => session.destroy() };
}
