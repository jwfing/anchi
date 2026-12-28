import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  request as httpRequest,
  type ServerResponse,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { connect as tlsConnect, createSecureContext, TLSSocket } from 'node:tls';
import { resolvePublic } from '@anchi/protocol/address';

/**
 * Traffic that skips the user's computer, on a sandbox machine with a network of its own. This
 * runs beside the agent's container, never in it, and asks the host's proxy first, which decides
 * and audits as if it were to carry the traffic itself:
 *
 * - A connection to a host where no credential of the user's could be due (npm, PyPI, a public
 *   download) goes straight there, unread, and only to a public address.
 * - Git's TLS to github.com ends here. A fetch goes straight to GitHub.
 *
 * Everything else, and whatever is refused or fails, goes through the host's proxy as if this
 * were not here. `token` is a placeholder the machine's own outbound proxy replaces; it only ever
 * leaves in a fetch the host's proxy has just allowed to carry the GitHub credential.
 */
export interface DirectOptions {
  /** A certificate for github.com that only this sandbox trusts. */
  cert: string;
  key: string;
  /** What the host proxy's certificates are checked against. */
  proxyCa: string;
  token?: string;
  /** Replaced by tests. */
  github?: { host: string; port: number; ca: string };
  resolve?: typeof resolvePublic;
  port?: number;
}

const HOST = 'github.com';
/** Git sends the wants of a fetch; a longer body is not kept for a second try. */
const BODY_MAX = 1024 * 1024;
const ANSWER_MS = 60_000;
const CONNECT_MS = 10_000;
const FETCH =
  /^\/(?!\.{1,2}\/)[A-Za-z0-9._-]+\/(?!\.{1,2}\/)[A-Za-z0-9._-]+\/(info\/refs\?service=git-upload-pack|git-upload-pack)$/;
const SENT = [
  'accept',
  'accept-encoding',
  'accept-language',
  'content-encoding',
  'content-type',
  'git-protocol',
  'user-agent',
];
const HOP = ['connection', 'expect', 'keep-alive', 'proxy-connection'];

export function isFetch(method = '', url = ''): boolean {
  const kind = FETCH.exec(url)?.[1];
  return kind === 'git-upload-pack' ? method === 'POST' : kind !== undefined && method === 'GET';
}

/** The host of a whole `CONNECT host:443` head, and whether git sent it. */
export function connectTarget(head: Buffer): { host: string; git: boolean } | null {
  const text = head.toString('latin1');
  const host = /^CONNECT ([A-Za-z0-9.-]{1,253}):443 HTTP\/1\.1\r\n/.exec(text)?.[1];
  // The head and nothing after it: its first empty line is the end.
  if (!host || text.split('\r\n\r\n', 2)[1] !== '' || !text.endsWith('\r\n\r\n')) return null;
  return {
    host: host.toLowerCase().replace(/\.+$/, ''),
    git: /\r\nuser-agent: git\//i.test(text),
  };
}

const ESTABLISHED = 'HTTP/1.1 200 Connection established\r\n\r\n';

function without(headers: IncomingHttpHeaders, names: string[]): IncomingHttpHeaders {
  return Object.fromEntries(Object.entries(headers).filter(([k]) => !names.includes(k)));
}

/** The body, or what was read of it when it is longer than BODY_MAX. */
function read(req: IncomingMessage): Promise<{ body: Buffer; whole: boolean }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const done = (whole: boolean) => {
      req.off('data', onData).off('end', onEnd);
      if (!whole) req.pause();
      resolve({ body: Buffer.concat(chunks), whole });
    };
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      if ((size += chunk.length) > BODY_MAX) done(false);
    };
    const onEnd = () => done(true);
    req.on('data', onData).on('end', onEnd);
    req.once('close', () => reject(new Error('git went away')));
  });
}

/** `open` reaches the host's proxy, `carry` hands it a connection as it is. */
export function directTraffic(
  options: DirectOptions,
  open: () => Duplex,
  carry: (socket: Socket) => void,
): (socket: Socket) => void {
  const { github = { host: HOST, port: 443, ca: undefined } } = options;

  /** CONNECT on the host's proxy: its status, and the connection when it was accepted. */
  const connectHost = (host: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; stream: Duplex }>((resolve, reject) => {
      const stream = open();
      stream.on('error', reject);
      const connect = httpRequest({
        method: 'CONNECT',
        path: `${host}:443`,
        headers: { host, ...headers },
        createConnection: () => stream,
      });
      connect.on('error', reject);
      connect.on('connect', (response, socket) => {
        if (response.statusCode !== 200) socket.destroy();
        resolve({ status: response.statusCode!, stream: socket });
      });
      connect.end();
    });

  /** TLS to github.com as the host's proxy presents it. */
  const throughHost = async (): Promise<Duplex> => {
    const { status, stream } = await connectHost(HOST);
    if (status !== 200) throw new Error(`the proxy answered ${status}`);
    return new Promise((resolve, reject) => {
      const tls = tlsConnect({ socket: stream, servername: HOST, ca: options.proxyCa });
      tls.once('secureConnect', () => resolve(tls));
      tls.on('error', reject);
    });
  };

  /** The connection to `host` itself, if the host's proxy allows it and it can be made. */
  const tunnel = async (host: string): Promise<Socket | null> => {
    if ((await connectHost(host, { 'anchi-direct': '1' })).status !== 204) return null;
    const { address } = await (options.resolve ?? resolvePublic)(host);
    if (!address) return null;
    return new Promise((resolve, reject) => {
      const upstream = connect({ host: address, port: options.port ?? 443, allowHalfOpen: true });
      const timer = setTimeout(() => upstream.destroy(new Error('no answer')), CONNECT_MS);
      upstream.on('error', reject);
      upstream.on('close', () => clearTimeout(timer));
      upstream.once('connect', () => {
        clearTimeout(timer);
        resolve(upstream);
      });
    });
  };

  /** Whether the host's proxy allows this fetch, and with the GitHub credential. */
  const allowed = async (req: IncomingMessage): Promise<{ credential: boolean } | null> => {
    const tls = await throughHost();
    return new Promise((resolve, reject) => {
      const ask = httpRequest(
        {
          method: req.method,
          path: req.url,
          headers: { host: HOST, 'anchi-direct': '1', 'content-length': '0', connection: 'close' },
          createConnection: () => tls,
        },
        (answer) => {
          answer.resume();
          tls.destroy();
          resolve(
            answer.statusCode === 204
              ? { credential: answer.headers['anchi-credential'] === 'yes' }
              : null,
          );
        },
      );
      ask.on('error', reject);
      ask.end();
    });
  };

  const fetch = (req: IncomingMessage, body: Buffer, credential: boolean) =>
    new Promise<IncomingMessage>((resolve, reject) => {
      const headers: Record<string, string> = {
        host: HOST,
        ...Object.fromEntries(
          SENT.flatMap((k) => (req.headers[k] === undefined ? [] : [[k, String(req.headers[k])]])),
        ),
        ...(req.method === 'POST' ? { 'content-length': String(body.length) } : {}),
      };
      if (credential && options.token)
        headers.authorization = `Basic ${Buffer.from(`x-access-token:${options.token}`).toString('base64')}`;
      const out = httpsRequest(
        { ...github, servername: HOST, method: req.method, path: req.url, headers },
        (answer) => {
          clearTimeout(timer);
          resolve(answer);
        },
      );
      const timer = setTimeout(() => out.destroy(new Error('no answer')), ANSWER_MS);
      out.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      out.end(body);
    });

  const answer = (from: IncomingMessage, res: ServerResponse) => {
    res.writeHead(from.statusCode!, without(from.headers, [...HOP, 'transfer-encoding']));
    from.on('error', () => res.destroy());
    // Cut short, an answer must not look complete to git.
    from.on('close', () => void (from.complete || res.destroy()));
    res.on('close', () => from.destroy());
    from.pipe(res);
  };

  const viaHost = async (req: IncomingMessage, res: ServerResponse, start?: Buffer) => {
    const tls = await throughHost();
    const out = httpRequest(
      {
        method: req.method,
        path: req.url,
        headers: { ...without(req.headers, HOP), connection: 'close' },
        createConnection: () => tls,
      },
      (from) => answer(from, res),
    );
    out.on('error', () => res.destroy());
    res.on('close', () => tls.destroy());
    if (start?.length) out.write(start);
    if (req.readableEnded) out.end();
    else req.pipe(out);
  };

  const serve = async (req: IncomingMessage, res: ServerResponse) => {
    if (!isFetch(req.method, req.url)) return viaHost(req, res);
    const { body, whole } = await read(req);
    if (whole) {
      const verdict = await allowed(req).catch(() => null);
      const from = verdict && (await fetch(req, body, verdict.credential).catch(() => null));
      if (from?.statusCode === 200) return answer(from, res);
      from?.destroy();
    }
    return viaHost(req, res, body);
  };

  const server = createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    serve(req, res).catch(() => {
      if (res.headersSent) return void res.destroy();
      res.writeHead(502, { 'content-type': 'text/plain', connection: 'close' });
      res.end('anchi: the proxy cannot be reached\n');
    });
  });
  server.on('clientError', (_err, socket) => socket.destroy());
  const secureContext = createSecureContext({ cert: options.cert, key: options.key });
  const takeGit = (socket: Socket) => {
    socket.write(ESTABLISHED);
    const tls = new TLSSocket(socket, {
      isServer: true,
      secureContext,
      ALPNProtocols: ['http/1.1'],
    });
    tls.on('error', () => {});
    server.emit('connection', tls);
  };

  return (socket) => {
    const early = () => socket.destroy();
    socket.on('error', early);
    socket.once('end', early);
    socket.once('data', (head: Buffer) => {
      socket.pause();
      socket.off('end', early);
      const target = connectTarget(head);
      if (target?.git && target.host === HOST) return takeGit(socket);
      const asIs = () => {
        socket.unshift(head);
        carry(socket);
      };
      if (!target) return asIs();
      tunnel(target.host)
        .catch(() => null)
        .then((upstream) => {
          if (socket.destroyed) return void upstream?.destroy();
          if (!upstream) return asIs();
          upstream.on('error', early);
          upstream.on('close', () => socket.destroySoon());
          socket.on('close', () => upstream.destroy());
          socket.write(ESTABLISHED);
          socket.pipe(upstream).pipe(socket);
        });
    });
  };
}
