import { resolvePublic } from '@anchi/protocol/address';
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { connect, type Server as NetServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { createSecureContext, TLSSocket } from 'node:tls';
import {
  ControlError,
  type ProxyConnector,
  type SandboxConnector,
  SERVICE_CONNECTORS,
  SANDBOX_RUNTIMES,
  type SandboxRuntime,
} from '../control/protocol.ts';
import type { CredentialStore } from '../credentials/store.ts';
import { awsChunkResigner, type ChunkResigner } from '../sigv4/chunked.ts';
import { apply, type Credential } from '../rules/apply.ts';
import {
  classifyCredential,
  decide,
  type Decision,
  denyResponse,
  findRule,
  type Headers,
} from '../rules/decide.ts';
import { egressAllowed, egressAllowlist } from '../rules/egress.ts';
import {
  GIT_COMMANDS_MAX,
  gitPushCommands,
  gitUpdateSubject,
  highRisk,
  type RefUpdate,
  writeSummary,
} from '../rules/high-risk.ts';
import {
  type GithubIdentity,
  githubIdentity,
  verifyAccount,
  VerifyError,
  verifyRequests,
} from '../rules/verify.ts';
import { type Access, accessRefusal } from '../rules/access.ts';
import { isWrite } from '../rules/writes.ts';
import { RULES } from '../rules/table.ts';
import type { ConnectorServices } from '../services/connectors.ts';
import { type PullRequestFacts, pullRequestFacts } from './pull-request.ts';
import { VaultError } from '../vault/envelope.ts';
import type { Approvals } from './approvals.ts';
import type { Audit } from './audit.ts';
import type { CertificateAuthority } from './ca.ts';
import type { EgressSettings } from './settings.ts';
import { readBody, upstreamRequest } from './upstream.ts';

/** Bodies up to this size are read whole and decided with their contents; larger ones stream. */
export const STREAM_THRESHOLD = 8 * 1024 * 1024;
const HEAD_MAX = 64 * 1024;
const CREDENTIAL_ALERTS_MAX = 20;
/** A sandbox's start waits this long to learn who its commits are by. */
const GITHUB_IDENTITY_WAIT_MS = 5_000;
const GITHUB_IDENTITY_RETRY_MS = 60_000;
export const PRINCIPAL = 'host';
export const SANDBOXES_MAX = 32;
/** Each new host costs a signed certificate, so one sandbox cannot ask for them without end. */
export const SANDBOX_HOSTS_MAX = 500;

/** Who a connection belongs to: the user's sessions (`host`), or one task's sandbox. */
export interface Principal {
  task: string;
  agent: string;
  /** Everything a sandbox sends is terminated and decided; the user's own traffic is tunnelled. */
  sandbox: boolean;
  /** Set when its registration ends: nothing more is decided in its favour. */
  removed: boolean;
  grants: ReadonlySet<string>;
  ask: ReadonlySet<string>;
  highRiskDisabled: ReadonlySet<string>;
  access: Access;
  egress: ReadonlySet<string> | null;
  /** The user's own runtime logins are expected: a credential that is not a placeholder is not an alert. */
  ownCredentials: boolean;
  credentialAlerts: Set<string>;
  egressNotices: Set<string>;
}

export interface Registration {
  connectors: ProxyConnector[];
  ask: string[];
  high_risk_disabled: string[];
  egress: string[] | null;
  listen_port: number;
}

export interface SandboxRegistration {
  task: string;
  agent: string;
  runtime: SandboxRuntime;
  connectors: SandboxConnector[];
  ask: string[];
  high_risk_disabled: string[];
  egress: string[] | null;
  access?: Partial<Record<SandboxConnector, 'read' | 'comment'>>;
  comment_on?: string | null;
}

/** What a listener's connections act as; the listener decides it, never the client. */
interface Session {
  principal: Principal | null;
}

interface Sandbox extends Session {
  principal: Principal;
  server: Server;
  path: string;
  /** A listener per connector the services process works itself. */
  services: { server: NetServer; path: string }[];
  sockets: Set<Socket>;
  hosts: Set<string>;
}

interface Target {
  session: Session;
  host: string;
  port: number;
  tls: boolean;
}

type Refusal = { status: number; body: Buffer; headers: Headers };

/**
 * The egress proxy of a host placement: a loopback listener the user's sessions are pointed
 * at. CONNECTs to hosts whose rule the principal is granted are terminated and decided
 * request by request as the Python proxy's `handle` did; every other CONNECT is an opaque
 * tunnel, still subject to the egress list and the public-address check by name, so the
 * runtimes' own model traffic passes untouched.
 *
 * A task's sandbox gets a listener of its own, a Unix socket only the daemon's relay for that
 * sandbox connects to. Its traffic is all terminated, as a cell's is, and its runtime's
 * credential is injected too.
 */
export class HostProxy {
  private readonly host: Session = { principal: null };
  private readonly sandboxes = new Map<string, Sandbox>();
  private githubWho: { key: string; identity: GithubIdentity | null; retryAt: number } | null =
    null;
  listenPort: number | null = null;
  private outer?: Server;
  private readonly inner: Server;
  private readonly targets = new WeakMap<Socket, Target>();

  constructor(
    private readonly deps: {
      ca: CertificateAuthority;
      audit: Audit;
      approvals: Approvals;
      credentials: CredentialStore;
      settings: () => EgressSettings;
      log: (line: string) => void;
      /** Directory of the sandboxes' sockets; without it no sandbox can be registered. */
      sandboxDir?: string;
      services?: ConnectorServices;
      /** Tests point hosts at local servers; the real proxy resolves and checks every host. */
      network?: {
        resolve?: (host: string) => Promise<{ address: string | null; reason: string | null }>;
        port?: (host: string, port: number) => number;
        ca?: string;
      };
    },
  ) {
    this.inner = createHttpServer(
      { maxHeaderSize: HEAD_MAX },
      (req, res) => void this.onRequest(req, res),
    );
    this.inner.on('upgrade', (_req, socket) => {
      // 426 and nothing else: Codex then uses HTTPS at once; any other status it retries first.
      socket.end(
        'HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\nanchi: no WebSocket on a terminated host\n',
      );
    });
    this.inner.on('clientError', (_err, socket) => socket.destroy());
  }

  /** The user's sessions' registration. */
  get principal(): Principal | null {
    return this.host.principal;
  }

  private resolve(host: string): Promise<{ address: string | null; reason: string | null }> {
    return (this.deps.network?.resolve ?? resolvePublic)(host);
  }

  private port(host: string, port: number): number {
    return this.deps.network?.port ? this.deps.network.port(host, port) : port;
  }

  // ── lifecycle ────────────────────────────────────────────

  async register(spec: Registration): Promise<{ listen_port: number }> {
    const grants = new Set<string>(spec.connectors);
    const principal: Principal = {
      task: PRINCIPAL,
      agent: PRINCIPAL,
      sandbox: false,
      removed: false,
      grants,
      ask: new Set(spec.ask.filter((c) => grants.has(c))),
      access: { levels: {}, commentOn: null },
      highRiskDisabled: new Set(spec.high_risk_disabled),
      egress: egressAllowlist(spec.egress, grants),
      ownCredentials: true,
      credentialAlerts: new Set(),
      egressNotices: new Set(),
    };
    this.host.principal = principal;
    if (this.listenPort !== spec.listen_port) {
      await this.stopListener();
      await this.listen(spec.listen_port);
    }
    this.deps.audit.row({
      event: 'register',
      task: PRINCIPAL,
      agent: PRINCIPAL,
      grants: [...grants].sort(),
      ask: [...principal.ask].sort(),
      high_risk_disabled: [...principal.highRiskDisabled].sort(),
      egress: principal.egress ? [...principal.egress].sort() : null,
      listen_port: spec.listen_port,
    });
    return { listen_port: spec.listen_port };
  }

  async unregister(): Promise<{ removed: boolean }> {
    const removed = this.host.principal !== null;
    this.host.principal = null;
    await this.stopListener();
    if (removed) this.deps.audit.row({ event: 'unregister', task: PRINCIPAL });
    return { removed };
  }

  /**
   * Opens a sandbox's own listener and says where it is. The caller connects the sandbox's relay
   * to that path and to nothing else; the path is what identifies the sandbox from then on.
   */
  async registerSandbox(spec: SandboxRegistration): Promise<{
    socket: string;
    services: Record<string, string>;
    identifiers: Record<string, string>;
  }> {
    const dir = this.deps.sandboxDir;
    if (!dir) throw new ControlError('SANDBOXES_UNAVAILABLE');
    if (spec.task === PRINCIPAL) throw new ControlError('BAD_TASK');
    if (this.sandboxes.has(spec.task)) throw new ControlError('SANDBOX_EXISTS');
    if (this.sandboxes.size >= SANDBOXES_MAX) throw new ControlError('TOO_MANY_SANDBOXES');
    if (!spec.ask.every((c) => (spec.connectors as string[]).includes(c)))
      throw new ControlError('BAD_APPROVALS');
    const levels = Object.entries(spec.access ?? {}) as [string, 'read' | 'comment'][];
    const commentOn = spec.comment_on ?? null;
    if (
      !levels.every(
        ([c, level]) =>
          (spec.connectors as string[]).includes(c) &&
          (level !== 'comment' || (c === 'github' && commentOn)),
      )
    )
      throw new ControlError('BAD_ACCESS');
    // Its own runtime's credential only, and only while there is one.
    const identifiers = this.deps.credentials.runtimeIdentifiers(spec.runtime);
    if ((spec.connectors as string[]).includes('aws')) {
      // Not whether the credentials still work: they may be renewed while the sandbox runs.
      const region = this.deps.credentials.awsRegion();
      if (region) identifiers.aws_region = region;
    }
    const grants = new Set<string>([...spec.connectors, spec.runtime]);
    const name = randomBytes(6).toString('hex');
    const path = join(dir, `${name}.sock`);
    const wanted = SERVICE_CONNECTORS.filter((c) => spec.connectors.includes(c));
    if (wanted.length && !this.deps.services) throw new ControlError('SERVICES_UNAVAILABLE');
    const principal: Principal = {
      task: spec.task,
      agent: spec.agent,
      sandbox: true,
      removed: false,
      grants,
      ask: new Set(spec.ask),
      access: { levels: Object.fromEntries(levels), commentOn },
      highRiskDisabled: new Set(spec.high_risk_disabled),
      egress: egressAllowlist(spec.egress, grants),
      ownCredentials: false,
      credentialAlerts: new Set(),
      egressNotices: new Set(),
    };
    const sockets = new Set<Socket>();
    const sandbox: Sandbox = {
      principal,
      path,
      sockets,
      hosts: new Set(),
      server: null as never,
      services: wanted.map((id) => ({
        server: this.deps.services!.listener(id, principal),
        path: join(dir, `${name}-${id}.sock`),
      })),
    };
    sandbox.server = this.createListener(sandbox);
    const listeners = [{ server: sandbox.server as NetServer, path }, ...sandbox.services];
    for (const { server } of listeners)
      server.on('connection', (socket: Socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
      });
    // Reserved before the first await, so a second registration cannot take the same task.
    this.sandboxes.set(spec.task, sandbox);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      for (const l of listeners) {
        await new Promise<void>((resolve, reject) => {
          l.server.once('error', reject);
          l.server.listen(l.path, resolve);
        });
        chmodSync(l.path, 0o600);
      }
    } catch (err) {
      for (const { server } of listeners) server.close();
      this.sandboxes.delete(spec.task);
      this.deps.log(`sandbox listener: ${(err as Error).message}`);
      throw new ControlError('LISTEN_FAILED');
    }
    if (grants.has('github')) {
      const who = await this.githubAccount();
      // Unregistered while GitHub was asked: its listeners are gone.
      if (this.sandboxes.get(spec.task) !== sandbox) throw new ControlError('SANDBOX_ENDED');
      if (who) {
        identifiers.github_login = who.github_login;
        identifiers.github_id = String(who.github_id);
        identifiers.github_name = who.github_name;
      }
    }
    this.deps.audit.row({
      event: 'register',
      task: spec.task,
      agent: spec.agent,
      grants: [...grants].sort(),
      ask: [...principal.ask].sort(),
      high_risk_disabled: [...principal.highRiskDisabled].sort(),
      egress: principal.egress ? [...principal.egress].sort() : null,
      ...(levels.length ? { access: principal.access.levels, comment_on: commentOn } : {}),
    });
    return {
      socket: path,
      services: Object.fromEntries(wanted.map((id, i) => [id, sandbox.services[i]!.path])),
      identifiers,
    };
  }

  /** Ends a sandbox's access at once: open connections, held writes and the listener. */
  async unregisterSandbox(task: string): Promise<{ removed: boolean }> {
    const sandbox = this.sandboxes.get(task);
    if (!sandbox) return { removed: false };
    this.sandboxes.delete(task);
    sandbox.principal.removed = true;
    this.deps.approvals.drop(task);
    for (const socket of sandbox.sockets) socket.destroy();
    await Promise.all(
      [sandbox, ...sandbox.services].map(async ({ server, path }) => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(path, { force: true });
      }),
    );
    this.deps.audit.row({ event: 'unregister', task, agent: sandbox.principal.agent });
    return { removed: true };
  }

  listSandboxes(): { task: string; agent: string }[] {
    return [...this.sandboxes.values()].map(({ principal: { task, agent } }) => ({ task, agent }));
  }

  private createListener(session: Session): Server {
    const server = createHttpServer(
      { maxHeaderSize: HEAD_MAX },
      (req, res) => void this.onRequest(req, res, session),
    );
    server.on(
      'connect',
      (req, socket, head) => void this.onConnect(session, req, socket as Socket, head),
    );
    server.on('upgrade', (_req, socket) => socket.destroy());
    server.on('clientError', (_err, socket) => socket.destroy());
    return server;
  }

  private listen(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = this.createListener(this.host);
      server.once('error', (err: NodeJS.ErrnoException) => {
        reject(new ControlError(err.code === 'EADDRINUSE' ? 'PORT_IN_USE' : 'LISTEN_FAILED'));
      });
      server.listen(port, '127.0.0.1', () => {
        this.outer = server;
        this.listenPort = port;
        resolve();
      });
    });
  }

  async stopListener(): Promise<void> {
    const server = this.outer;
    this.outer = undefined;
    this.listenPort = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  async stop(): Promise<void> {
    await Promise.all([...this.sandboxes.keys()].map((task) => this.unregisterSandbox(task)));
    await this.stopListener();
    this.inner.closeAllConnections();
  }

  // ── connections ──────────────────────────────────────────

  private refuseConnect(socket: Socket, status: number, text: string): void {
    const body = `anchi: ${text}\n`;
    socket.end(
      `HTTP/1.1 ${status} ${status === 403 ? 'Forbidden' : 'Bad Gateway'}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    );
  }

  private async onConnect(
    session: Session,
    req: IncomingMessage,
    socket: Socket,
    head: Buffer,
  ): Promise<void> {
    socket.on('error', () => {});
    const principal = session.principal;
    const [rawHost, rawPort] = (req.url ?? '').split(':');
    const host = (rawHost ?? '').toLowerCase().replace(/\.+$/, '');
    const port = Number(rawPort || 443);
    if (!principal) return this.refuseConnect(socket, 403, 'no session is registered');
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535)
      return this.refuseConnect(socket, 400, 'bad CONNECT target');
    if (!egressAllowed(principal.egress, host)) {
      this.deps.audit.row({
        decision: 'egress-denied',
        host: host.slice(0, 200),
        task: principal.task,
        agent: principal.agent,
      });
      this.noteEgressDenied(principal, host);
      return this.refuseConnect(socket, 403, `${host} is not in the egress list`);
    }
    const rule = findRule(host);
    if ('anchi-direct' in req.headers) {
      // From the relay beside a remote sandbox (cell-runner/src/direct.ts): may this connection
      // skip this computer? Not to a host where a credential may be due, and not under an egress
      // list: inside a tunnel another site could be named than the one that was allowed.
      if (!principal.sandbox || principal.egress || port !== 443 || rule)
        return this.refuseConnect(socket, 403, `${host} is reached through this proxy only`);
      this.deps.audit.row({
        event: 'tunnel',
        route: 'direct',
        host: host.slice(0, 200),
        port,
        decision: 'pass',
        task: principal.task,
        agent: principal.agent,
      });
      return void socket.end('HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n');
    }
    if (principal.sandbox) {
      // Nothing of a sandbox leaves unread, so only what can be read is accepted.
      if (port !== 443)
        return this.refuseConnect(socket, 403, 'only HTTPS on port 443 leaves a sandbox');
      const { hosts } = this.sandboxes.get(principal.task)!;
      if (!hosts.has(host) && hosts.size >= SANDBOX_HOSTS_MAX)
        return this.refuseConnect(socket, 403, 'too many different hosts');
      hosts.add(host);
    } else if (!rule?.grant || !principal.grants.has(rule.grant) || port !== 443)
      return this.tunnel(principal, socket, head, host, port);
    let leaf: { cert: string; key: string };
    try {
      leaf = await this.deps.ca.leaf(host);
    } catch (err) {
      this.deps.log(`certificate for ${host}: ${(err as Error).message}`);
      return this.refuseConnect(socket, 502, 'no certificate for this host');
    }
    if (principal.removed || socket.destroyed) return void socket.destroy();
    socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
    if (head.length) socket.unshift(head);
    const tls = new TLSSocket(socket, {
      isServer: true,
      secureContext: createSecureContext({ key: leaf.key, cert: leaf.cert }),
      ALPNProtocols: ['http/1.1'],
    });
    tls.on('error', () => {});
    this.targets.set(tls, { session, host, port, tls: true });
    this.inner.emit('connection', tls);
  }

  /** Bytes both ways to the checked address; nothing inside is read. */
  private async tunnel(
    principal: Principal,
    socket: Socket,
    head: Buffer,
    host: string,
    port: number,
  ): Promise<void> {
    const { address, reason } = await this.resolve(host);
    if (!address) {
      this.deps.audit.row({
        decision: 'blocked-destination',
        host: host.slice(0, 200),
        reason,
        task: principal.task,
        agent: principal.agent,
      });
      return this.refuseConnect(socket, 502, reason ?? 'no address');
    }
    const upstream = connect({ host: address, port: this.port(host, port) });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    socket.on('close', () => upstream.destroy());
    upstream.on('close', () => socket.destroy());
    upstream.on('connect', () => {
      this.deps.audit.row({
        event: 'tunnel',
        host: host.slice(0, 200),
        port,
        decision: 'pass',
        task: principal.task,
        agent: principal.agent,
      });
      socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
      if (head.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
  }

  // ── requests ─────────────────────────────────────────────

  private respond(res: ServerResponse, refusal: Refusal): void {
    // Refusal bodies can quote request-derived text (a host, a path): never served as HTML.
    const type =
      refusal.headers['content-type'] === 'application/x-git-receive-pack-result'
        ? 'application/x-git-receive-pack-result'
        : 'text/plain; charset=utf-8';
    res.writeHead(refusal.status, {
      ...refusal.headers,
      'content-type': type,
      'x-content-type-options': 'nosniff',
      'content-length': String(refusal.body.length),
      connection: 'close',
    });
    res.end(refusal.body);
  }

  private async onRequest(
    req: IncomingMessage,
    res: ServerResponse,
    session?: Session,
  ): Promise<void> {
    req.on('error', () => {});
    res.on('error', () => {});
    try {
      await this.serve(req, res, session);
    } catch (err) {
      this.deps.log(`request failed: ${(err as Error).message}`);
      if (!res.headersSent)
        this.respond(res, {
          status: 502,
          body: Buffer.from('anchi: proxy error\n'),
          headers: { 'content-type': 'text/plain' },
        });
      else res.destroy();
    }
  }

  private async serve(
    req: IncomingMessage,
    res: ServerResponse,
    listener?: Session,
  ): Promise<void> {
    const target = this.targets.get(req.socket as Socket);
    const principal = (target?.session ?? listener)?.principal;
    if (!principal) return this.respond(res, plain(403, 'no session is registered'));
    let host: string;
    let port: number;
    let tls: boolean;
    let path: string;
    if (target) {
      ({ host, port, tls } = target);
      path = req.url ?? '/';
    } else {
      // A plain-HTTP request through the proxy, in absolute form.
      const match = /^http:\/\/([^/?#]+)([^#]*)$/i.exec(req.url ?? '');
      if (!match) return this.respond(res, plain(400, 'absolute http:// URLs only'));
      const [hostPart, portPart] = match[1]!.split(':');
      host = hostPart!.toLowerCase().replace(/\.+$/, '');
      port = Number(portPart || 80);
      tls = false;
      path = match[2] || '/';
    }
    const headers: Headers = {};
    for (const [k, v] of Object.entries(req.headers))
      if (v !== undefined) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
    delete headers['proxy-authorization'];
    const direct = 'anchi-direct' in headers;
    delete headers['anchi-direct'];
    const named = (headers.host ?? host).split(':')[0]!.toLowerCase().replace(/\.+$/, '');
    const consistent = named === host;
    const method = (req.method ?? 'GET').toUpperCase();
    const cleanPath = path.split('?', 1)[0]!;
    if (direct && !(principal.sandbox && port === 443 && isGitFetch(method, host, path)))
      return this.respond(res, plain(400, 'only a git fetch from github.com can go directly'));
    const length =
      headers['content-length'] === undefined ? null : Number(headers['content-length']);
    const chunkedPush =
      method === 'POST' &&
      cleanPath.endsWith('/git-receive-pack') &&
      length === null &&
      !('content-encoding' in headers);
    const push = chunkedPush && !principal.ask.has('github');
    const streamed =
      (length !== null && length > STREAM_THRESHOLD) ||
      (length === null &&
        !push &&
        method !== 'GET' &&
        method !== 'HEAD' &&
        'transfer-encoding' in headers);
    if (push)
      return this.servePush(req, res, principal, { host, port, tls, path, headers, consistent });
    if (streamed)
      return this.serveStreamed(req, res, principal, {
        host,
        port,
        tls,
        path,
        headers,
        consistent,
        method,
      });
    const body = await readBody(req, STREAM_THRESHOLD + 1);
    if (body.length > STREAM_THRESHOLD)
      return this.respond(res, plain(413, 'a body of unknown length over 8 MiB is not forwarded'));
    const verdict = await this.handle(principal, {
      method,
      host,
      port,
      tls,
      path,
      headers,
      body,
      consistent,
      streamed: false,
      direct,
    });
    if ('refusal' in verdict) return this.respond(res, verdict.refusal);
    if (direct) {
      // The relay beside a remote sandbox carries it out (cell-runner/src/direct.ts), with a
      // read-only token of its own; the credential added here goes nowhere.
      res.writeHead(204, {
        'anchi-credential': verdict.decision.action === 'inject' ? 'yes' : 'no',
        connection: 'close',
      });
      return void res.end();
    }
    await this.forward(principal, res, {
      host,
      port,
      tls,
      method,
      path,
      headers: verdict.headers,
      body,
    });
  }

  /**
   * Decide, hold for approval and inject, as the Python proxy's `handle`: the outgoing headers,
   * or a refusal. `streamed` requests are decided on their headers alone.
   */
  private async handle(
    principal: Principal,
    r: {
      method: string;
      host: string;
      port: number;
      tls: boolean;
      path: string;
      headers: Headers;
      body: Buffer;
      consistent: boolean;
      streamed: boolean;
      push?: boolean;
      direct?: boolean;
    },
  ): Promise<
    | { refusal: Refusal }
    | {
        headers: Headers;
        decision: Decision;
        resigner: ChunkResigner | null;
        entry: Record<string, unknown>;
      }
  > {
    const audit = this.deps.audit;
    const cleanPath = r.path.split('?', 1)[0]!;
    const d = decide(r.method, r.host, r.path, r.headers, r.body, principal.grants);
    const entry: Record<string, unknown> = {
      task: principal.task,
      agent: principal.agent,
      method: r.method,
      host: r.host,
      path: cleanPath.slice(0, 500),
      client_cred: classifyCredential(r.headers),
      rule: d.rule?.name ?? null,
      op: d.op,
      decision: d.reason === null ? d.action : `${d.action}:${d.reason}`,
      ...(r.direct ? { route: 'direct' } : {}),
    };
    if (entry.client_cred === 'other' && !principal.ownCredentials)
      this.alertCredential(principal, entry);
    if (!r.consistent) {
      // The session asked for one host and named another: nothing leaves.
      entry.decision = 'host-mismatch';
      audit.row(entry);
      return { refusal: plain(400, 'the Host header does not name the host the request goes to') };
    }
    if (!egressAllowed(principal.egress, r.host)) {
      entry.decision = 'egress-denied';
      audit.row(entry);
      this.noteEgressDenied(principal, r.host);
      return { refusal: plain(403, `${r.host} is not in the egress list`) };
    }
    if (d.action === 'deny') {
      audit.row(entry);
      return { refusal: denyResponse(d, r.headers) };
    }
    if (d.action === 'pass') {
      audit.row(entry);
      return { headers: r.headers, decision: d, resigner: null, entry };
    }
    if (!r.tls || r.port !== 443) {
      entry.decision = 'deny:not-https';
      audit.row(entry);
      return { refusal: plain(403, `credentials for ${r.host} are sent over HTTPS only`) };
    }
    const rule = d.rule!;
    const refused = accessRefusal(principal.access, d, { ...r, unread: r.streamed });
    if (refused) {
      entry.decision = 'deny:access';
      audit.row(entry);
      return { refusal: plain(403, refused) };
    }
    if (r.streamed && !r.push && !(rule.kind === 'aws_sigv4' && (d.op ?? '').startsWith('s3:'))) {
      entry.decision = 'pass:streamed';
      audit.row(entry);
      return { headers: r.headers, decision: d, resigner: null, entry };
    }
    // High-risk operations wait for the user whatever the settings; other writes wait when the
    // session's approvals ask for the connector.
    const risk = r.streamed
      ? null
      : highRisk(
          d,
          r.method,
          r.path,
          r.body,
          this.deps.settings().high_risk_disabled.concat([...principal.highRiskDisabled]),
        );
    if (
      !r.streamed &&
      (risk ||
        (rule.grant !== null &&
          principal.ask.has(rule.grant) &&
          isWrite(d, r.method, r.path, r.body)))
    ) {
      entry.risk = risk ? risk[0] : null;
      const outcome = await this.deps.approvals.ask({
        task: principal.task,
        agent: principal.agent,
        connector: rule.grant ?? '',
        operation: String(d.op ?? ''),
        host: r.host,
        summary: writeSummary(d, r.method, cleanPath, r.body),
        reason: risk ? `high-risk: ${risk[1]}` : `approvals: ${rule.grant} asks`,
      });
      entry.approval = outcome;
      if (outcome !== 'approved') {
        entry.decision = `held-${outcome}`;
        audit.row(entry);
        return {
          refusal: plain(
            403,
            `approval for this write ${outcome === 'timeout' ? 'timed out' : 'was denied'}`,
          ),
        };
      }
    }
    if (principal.removed) {
      entry.decision = 'deny:unregistered';
      audit.row(entry);
      return { refusal: plain(403, 'no session is registered') };
    }
    let credential: Credential;
    try {
      credential = this.credential(rule.grant ?? '');
    } catch (err) {
      entry.decision = 'missing-credential';
      entry.reason = String((err as Error).message).slice(0, 100);
      audit.row(entry);
      if (rule.grant === 'aws' && principal.sandbox)
        this.deps.approvals.broadcast({
          type: 'unavailable',
          task: principal.task,
          connector: 'aws',
          code: entry.reason as string,
        });
      return { refusal: plain(502, `credential unavailable (${(err as Error).message})`) };
    }
    let fresh: Headers;
    let resigner: ChunkResigner | null = null;
    try {
      fresh = apply(
        d,
        r.method,
        `${r.host.includes(':') ? 'https' : 'https'}://${r.host}${r.path}`,
        r.headers,
        r.body,
        credential,
      );
      if (rule.kind === 'aws_sigv4') resigner = awsChunkResigner(fresh, credential as never);
    } catch (err) {
      entry.decision = 'rejected';
      entry.reason = String((err as Error).message).slice(0, 200);
      audit.row(entry);
      return { refusal: plain(403, String((err as Error).message)) };
    }
    audit.row(entry);
    return { headers: fresh, decision: d, resigner, entry };
  }

  /** Opens the upstream connection to the checked address and relays the response. */
  private async forward(
    principal: Principal,
    res: ServerResponse,
    r: {
      host: string;
      port: number;
      tls: boolean;
      method: string;
      path: string;
      headers: Headers;
      body: Buffer | import('node:stream').Readable | null;
    },
  ): Promise<void> {
    const { address, reason } = await this.resolve(r.host);
    if (!address) {
      this.deps.audit.row({
        decision: 'blocked-destination',
        host: r.host.slice(0, 200),
        reason,
        task: principal.task,
        agent: principal.agent,
      });
      return this.respond(res, plain(502, reason ?? 'no address'));
    }
    let upstream;
    try {
      upstream = await upstreamRequest({
        address,
        host: r.host,
        port: this.port(r.host, r.port),
        ca: this.deps.network?.ca,
        tls: r.tls,
        method: r.method,
        path: r.path,
        headers: r.headers,
        body: r.body,
      });
    } catch (err) {
      this.deps.audit.row({
        decision: 'upstream-error',
        host: r.host.slice(0, 200),
        reason: String((err as Error).message).slice(0, 200),
        task: principal.task,
        agent: principal.agent,
      });
      return this.respond(res, plain(502, `upstream error: ${(err as Error).message}`));
    }
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(upstream.headers)) {
      if (
        v === undefined ||
        ['connection', 'keep-alive', 'transfer-encoding', 'proxy-connection'].includes(k)
      )
        continue;
      headers[k] = v;
    }
    res.writeHead(upstream.status, headers);
    upstream.body.on('error', () => res.destroy());
    res.on('close', () => upstream.body.destroy());
    upstream.body.pipe(res);
  }

  /** A streamed body (over 8 MiB, or chunked without a length): decided on the headers alone. */
  private async serveStreamed(
    req: IncomingMessage,
    res: ServerResponse,
    principal: Principal,
    r: {
      host: string;
      port: number;
      tls: boolean;
      path: string;
      headers: Headers;
      consistent: boolean;
      method: string;
    },
  ): Promise<void> {
    const verdict = await this.handle(principal, { ...r, body: Buffer.alloc(0), streamed: true });
    if ('refusal' in verdict) {
      req.resume();
      return this.respond(res, verdict.refusal);
    }
    let body: import('node:stream').Readable = req;
    const resigner = verdict.resigner;
    if (resigner) {
      const entry = verdict.entry;
      const audit = this.deps.audit;
      // Throwing ends the connection, so upstream gets a truncated body, never a forged one.
      body = req.pipe(
        new Transform({
          transform(chunk: Buffer, _enc, done) {
            try {
              done(null, resigner.feed(chunk));
            } catch (err) {
              audit.row({
                ...entry,
                decision: 'rejected',
                reason: String((err as Error).message).slice(0, 200),
              });
              done(err as Error);
            }
          },
          flush(done) {
            try {
              done(null, resigner.feed(Buffer.alloc(0)));
            } catch (err) {
              done(err as Error);
            }
          },
        }),
      );
    }
    await this.forward(principal, res, { ...r, headers: verdict.headers, body });
  }

  /**
   * A chunked git push: nothing of the body leaves until the ref updates at its start have
   * been read and checked; then all of it goes, or none of it and git gets a report of the
   * rejected refs. A high-risk push cannot wait for approval here, so it is refused.
   */
  private async servePush(
    req: IncomingMessage,
    res: ServerResponse,
    principal: Principal,
    r: {
      host: string;
      port: number;
      tls: boolean;
      path: string;
      headers: Headers;
      consistent: boolean;
    },
  ): Promise<void> {
    const verdict = await this.handle(principal, {
      ...r,
      method: 'POST',
      body: Buffer.alloc(0),
      streamed: true,
      push: true,
    });
    if ('refusal' in verdict) {
      req.resume();
      return this.respond(res, verdict.refusal);
    }
    const entry = verdict.entry;
    if (verdict.decision.action !== 'inject') {
      // Not granted: the push leaves as the session sent it.
      return this.forward(principal, res, {
        ...r,
        method: 'POST',
        headers: verdict.headers,
        body: req,
      });
    }
    let buffered = Buffer.alloc(0);
    let parsed: [RefUpdate[], Set<string>] | null = null;
    let failure: string | null = null;
    const ended = await new Promise<boolean>((resolve) => {
      const onData = (chunk: Buffer) => {
        buffered = Buffer.concat([buffered, chunk]);
        try {
          parsed = gitPushCommands(buffered.subarray(0, GIT_COMMANDS_MAX));
          if (parsed === null && buffered.length >= GIT_COMMANDS_MAX)
            throw new Error('the push ended before its ref updates');
        } catch (err) {
          failure = (err as Error).message;
        }
        if (parsed !== null || failure !== null) {
          req.removeListener('data', onData);
          req.pause();
          resolve(false);
        }
      };
      req.on('data', onData);
      req.once('end', () => {
        if (parsed === null && failure === null) failure = 'the push ended before its ref updates';
        resolve(true);
      });
      req.once('error', () => {
        failure = 'the push ended before its ref updates';
        resolve(true);
      });
    });
    const row = (updates: RefUpdate[], decision: string, extra: Record<string, unknown> = {}) => ({
      event: 'push',
      task: principal.task,
      agent: principal.agent,
      host: r.host,
      path: entry.path,
      op: `git push: ${updates
        .slice(0, 50)
        .map((u) => gitUpdateSubject(...u))
        .join(', ')}`.slice(0, 500),
      decision,
      ...extra,
    });
    const refuse = (updates: RefUpdate[], caps: Set<string>, risk: [string, string]) => {
      const reason = `${risk[1]}: a push this large cannot wait for approval; push to another branch and open a pull request`;
      this.deps.audit.row(row(updates, 'deny', { risk: risk[0], reason: reason.slice(0, 200) }));
      this.deps.approvals.broadcast({
        type: 'notice',
        task: principal.task,
        text: `⛔ git push refused: ${row(updates, 'deny').op.slice(10) || 'unreadable ref updates'} (${reason})`.slice(
          0,
          500,
        ),
      });
      req.resume();
      this.respond(
        res,
        gitRejection(
          updates.map((u) => u[2]),
          caps,
          reason,
        ),
      );
    };
    if (failure !== null || parsed === null)
      return refuse([], new Set(), ['github-push-unreadable', failure ?? 'unreadable']);
    const [updates, caps] = parsed as [RefUpdate[], Set<string>];
    const risk = highRisk(
      verdict.decision,
      'POST',
      r.path,
      buffered.subarray(0, GIT_COMMANDS_MAX),
      this.deps.settings().high_risk_disabled.concat([...principal.highRiskDisabled]),
    );
    if (risk) return refuse(updates, caps, risk);
    this.deps.audit.row(row(updates, 'inject'));
    entry.push = 'streamed';
    const { PassThrough } = await import('node:stream');
    const body = new PassThrough();
    body.write(buffered);
    if (ended) body.end();
    else {
      req.pipe(body);
      req.resume();
    }
    await this.forward(principal, res, { ...r, method: 'POST', headers: verdict.headers, body });
  }

  // ── credentials, verification, notices ───────────────────

  /** Read from the vault each time: one that ended or was removed a moment ago is not used. */
  private credential(grant: string): Credential {
    try {
      return (
        RUNTIME_GRANTS.has(grant)
          ? this.deps.credentials.runtimeCredential(grant as SandboxRuntime)
          : this.deps.credentials.egressCredential(grant)
      ) as Credential;
    } catch (err) {
      throw new Error(
        err instanceof VaultError || err instanceof ControlError
          ? ((err as { code?: string }).code ?? err.message)
          : 'CREDENTIAL_ERROR',
      );
    }
  }

  /** Calls the connector's identity endpoint with the stored credential, read afresh. */
  async verify(connector: string): Promise<{ connector: string; account: string }> {
    let credential: Credential;
    try {
      credential = this.credential(connector);
    } catch (err) {
      throw new ControlError(`NO_CREDENTIAL:${(err as Error).message}`);
    }
    let last: { status: number; body: Buffer; url: string } | null = null;
    for (const request of verifyRequests(connector, credential)) {
      const { host } = splitUrl(request.url);
      const { address } = await this.resolve(host);
      if (!address) throw new ControlError('VERIFY_UNREACHABLE');
      let status: number;
      let body: Buffer;
      try {
        const response = await upstreamRequest({
          address,
          host,
          port: this.port(host, 443),
          ca: this.deps.network?.ca,
          tls: true,
          method: request.method,
          path: request.url.slice(request.url.indexOf(host) + host.length) || '/',
          headers: { ...request.headers, host },
          body: request.body.length ? request.body : null,
          timeoutMs: 30_000,
        });
        status = response.status;
        body = await readBody(response.body, 65536);
      } catch {
        throw new ControlError('VERIFY_UNREACHABLE');
      }
      this.deps.audit.row({ event: 'verify', connector, status });
      last = { status, body, url: request.url };
      if (status !== 401 && status !== 403) break;
    }
    try {
      return { connector, account: verifyAccount(connector, last!.status, last!.body, last!.url) };
    } catch (err) {
      throw new ControlError(
        err instanceof VerifyError ? err.message : 'VERIFY_UNEXPECTED_RESPONSE',
      );
    }
  }

  /**
   * The account the stored GitHub token belongs to, for commit authorship: asked once per token,
   * and again after a while when it could not be read. Null then; the agent is the author.
   */
  private async githubAccount(): Promise<GithubIdentity | null> {
    let credential: Credential;
    try {
      credential = this.credential('github');
    } catch {
      return null;
    }
    const key = createHash('sha256').update(JSON.stringify(credential)).digest('hex');
    const known = this.githubWho;
    if (known?.key === key && (known.identity || Date.now() < known.retryAt)) return known.identity;
    let identity: GithubIdentity | null = null;
    let status = 0;
    try {
      const request = verifyRequests('github', credential)[0]!;
      const { host } = splitUrl(request.url);
      const { address } = await this.resolve(host);
      if (address) {
        const response = await upstreamRequest({
          address,
          host,
          port: this.port(host, 443),
          ca: this.deps.network?.ca,
          tls: true,
          method: request.method,
          path: request.url.slice(request.url.indexOf(host) + host.length) || '/',
          headers: { ...request.headers, host },
          body: null,
          timeoutMs: GITHUB_IDENTITY_WAIT_MS,
        });
        status = response.status;
        identity = githubIdentity(status, await readBody(response.body, 65536));
      }
    } catch {
      // Unreachable: the agent stays the author.
    }
    this.deps.audit.row({ event: 'identity', connector: 'github', status });
    this.githubWho = { key, identity, retryAt: Date.now() + GITHUB_IDENTITY_RETRY_MS };
    return identity;
  }

  /** What GitHub says about a pull request, for a workflow's check: fixed GETs, nothing else. */
  async pullRequest(ref: string, protectedPaths: string[]): Promise<PullRequestFacts> {
    const host = 'api.github.com';
    let credential: Credential;
    try {
      credential = this.credential('github');
    } catch (err) {
      throw new ControlError(`NO_CREDENTIAL:${(err as Error).message}`);
    }
    const rule = RULES.find((r) => r.name === 'github-api')!;
    try {
      return await pullRequestFacts(ref, protectedPaths, async (path, max) => {
        const { address } = await this.resolve(host);
        if (!address) throw new Error('GITHUB_UNREACHABLE');
        const headers = apply(
          { action: 'inject', rule, op: null, reason: null },
          'GET',
          `https://${host}${path}`,
          { 'user-agent': 'anchi-egress-verify', accept: 'application/vnd.github+json' },
          Buffer.alloc(0),
          credential,
        );
        const response = await upstreamRequest({
          address,
          host,
          port: this.port(host, 443),
          ca: this.deps.network?.ca,
          tls: true,
          method: 'GET',
          path,
          headers: { ...headers, host },
          body: null,
          timeoutMs: 15_000,
        }).catch(() => {
          throw new Error('GITHUB_UNREACHABLE');
        });
        const body = await readBody(response.body, max);
        this.deps.audit.row({ event: 'github.pull', path, status: response.status });
        return { status: response.status, data: JSON.parse(body.toString('utf8')) as unknown };
      });
    } catch (err) {
      const { message } = err as Error;
      throw new ControlError(/^[A-Z_]{3,40}$/.test(message) ? message : 'GITHUB_UNEXPECTED');
    }
  }

  private alertCredential(principal: Principal, entry: Record<string, unknown>): void {
    const host = String(entry.host);
    if (
      // Pulling a public image carries a token the registry just gave the client.
      (principal.sandbox && host === 'registry-1.docker.io') ||
      principal.credentialAlerts.has(host) ||
      principal.credentialAlerts.size >= CREDENTIAL_ALERTS_MAX
    )
      return;
    principal.credentialAlerts.add(host);
    this.deps.approvals.broadcast({
      type: 'credential',
      task: principal.task,
      agent: principal.agent,
      method: String(entry.method),
      host: host.slice(0, 200),
      path: String(entry.path).slice(0, 200),
    });
  }

  private noteEgressDenied(principal: Principal, host: string): void {
    if (principal.egressNotices.has(host) || principal.egressNotices.size >= CREDENTIAL_ALERTS_MAX)
      return;
    principal.egressNotices.add(host);
    this.deps.approvals.broadcast({
      type: 'notice',
      task: principal.task,
      text: `⛔ ${host.slice(0, 200)} is not in the egress list; the connection was refused. ${
        principal.sandbox
          ? `To allow it, add it to ${principal.agent}'s egress list`
          : 'To allow it, add it to egress in ~/.anchi/host/profile.json'
      }`,
    });
  }
}

const RUNTIME_GRANTS: ReadonlySet<string> = new Set(SANDBOX_RUNTIMES);

/** What cell-runner/src/direct.ts takes for a fetch; nothing here depends on it having looked. */
function isGitFetch(method: string, host: string, path: string): boolean {
  const kind = /^\/[\w.-]+\/[\w.-]+\/(info\/refs\?service=git-upload-pack|git-upload-pack)$/.exec(
    path,
  )?.[1];
  return (
    host === 'github.com' &&
    kind !== undefined &&
    method === (kind === 'git-upload-pack' ? 'POST' : 'GET')
  );
}

function plain(status: number, text: string): Refusal {
  return {
    status,
    body: Buffer.from(`anchi: ${text}\n`),
    headers: { 'content-type': 'text/plain' },
  };
}

const pkt = (line: Buffer) =>
  Buffer.concat([Buffer.from((line.length + 4).toString(16).padStart(4, '0')), line]);

/** What git shows as `! [remote rejected] REF (anchi: reason)`. */
export function gitRejection(refs: string[], caps: Set<string>, reason: string): Refusal {
  const message = Buffer.from(`anchi: ${reason}`, 'ascii');
  if (!refs.length || !(caps.has('report-status') || caps.has('report-status-v2'))) {
    return {
      status: 403,
      body: Buffer.concat([message, Buffer.from('\n')]),
      headers: { 'content-type': 'text/plain' },
    };
  }
  let report = Buffer.concat([
    pkt(Buffer.from('unpack ok\n')),
    ...refs.map((ref) =>
      pkt(Buffer.concat([Buffer.from(`ng ${ref} `), message, Buffer.from('\n')])),
    ),
    Buffer.from('0000'),
  ]);
  if (caps.has('side-band-64k') || caps.has('side-band')) {
    const size = caps.has('side-band-64k') ? 65515 : 995;
    const bands: Buffer[] = [];
    for (let i = 0; i < report.length; i += size)
      bands.push(pkt(Buffer.concat([Buffer.from([1]), report.subarray(i, i + size)])));
    report = Buffer.concat([...bands, Buffer.from('0000')]);
  }
  return {
    status: 200,
    body: report,
    headers: {
      'content-type': 'application/x-git-receive-pack-result',
      'cache-control': 'no-cache',
    },
  };
}

function splitUrl(url: string): { host: string } {
  const match = /^https?:\/\/([^/?#]*)/i.exec(url);
  return { host: match?.[1] ?? '' };
}
