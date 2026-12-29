import { constants, performServerHandshake, type ServerHttp2Stream } from 'node:http2';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';

/**
 * Host end of the egress relay (sandbox end: cell-runner/src/relay.ts). The channel is the stdio
 * of a command the daemon started in one sandbox, so everything arriving on it belongs to that
 * sandbox: `connect` must reach the listener registered for it and nothing else, and `services`
 * those registered for it by connector.
 *
 * The other end is untrusted. It can only open connections to those listeners, at most
 * MAX_CONNECTIONS at once; any other stream is refused, and a protocol error ends the channel.
 */
export const MAX_CONNECTIONS = 128;
const WINDOW = 8 * 1024 * 1024;

export interface HostRelay {
  /** The sandbox's socket is being served; rejects when the channel ends first. */
  ready: Promise<void>;
  /** Resolves when the channel has ended; every connection it carried is closed. */
  closed: Promise<void>;
  close(): void;
}

export function serveEgressRelay(
  channel: Duplex,
  connect: () => Socket,
  services: ReadonlyMap<string, () => Socket> = new Map(),
): HostRelay {
  const session = performServerHandshake(channel, {
    settings: {
      initialWindowSize: WINDOW,
      maxConcurrentStreams: MAX_CONNECTIONS,
      maxHeaderListSize: 4096,
    },
  });
  session.setLocalWindowSize(WINDOW * 2);
  const sockets = new Set<Socket>();
  let markReady!: () => void;
  let failReady!: (err: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    markReady = resolve;
    failReady = reject;
  });
  ready.catch(() => {});
  const closed = new Promise<void>((resolve) => {
    session.once('close', () => {
      channel.destroy();
      failReady(new Error('RELAY_CLOSED'));
      for (const socket of sockets) socket.destroy();
      resolve();
    });
  });
  session.on('error', () => session.destroy());
  // A sandbox that dies ends its side; the session must not outlive the channel.
  for (const event of ['end', 'close', 'error']) channel.on(event, () => session.destroy());

  const refuse = (stream: ServerHttp2Stream, status: number) => {
    stream.respond({ ':status': status }, { endStream: true });
    stream.close();
  };
  session.on('stream', (stream, headers) => {
    stream.on('error', () => {});
    // Cancelled by the other end in the same read that opened it; answering it would throw, and
    // nothing here would catch that.
    if (stream.destroyed || stream.closed) return;
    if (headers[':method'] !== 'POST') return refuse(stream, 405);
    if (headers[':path'] === '/ready') {
      markReady();
      return refuse(stream, 200);
    }
    const path = String(headers[':path']);
    const target =
      path === '/proxy'
        ? connect
        : services.get(/^\/service\/([a-z]{1,20})$/.exec(path)?.[1] ?? '');
    if (!target) return refuse(stream, 404);
    // The settings above are only advice until the other end has acknowledged them.
    if (sockets.size >= MAX_CONNECTIONS) return refuse(stream, 503);
    const socket = target();
    sockets.add(socket);
    socket.on('error', () => {});
    // After a clean end the pipe finishes the stream, with what is still buffered in it.
    socket.on('close', (failed) => {
      sockets.delete(socket);
      if (failed || !socket.readableEnded) stream.close(constants.NGHTTP2_CANCEL);
    });
    stream.on('close', () => {
      if (stream.readableEnded && !stream.rstCode) socket.destroySoon();
      else socket.destroy();
    });
    stream.respond({ ':status': 200 });
    stream.pipe(socket).pipe(stream);
  });
  return { ready, closed, close: () => session.destroy() };
}
