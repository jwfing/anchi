import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { ControlError, SERVICE_CONNECTORS, type ServiceConnector } from '../control/protocol.ts';
import type { CredentialStore } from '../credentials/store.ts';
import type { Approvals } from '../proxy/approvals.ts';
import type { Audit } from '../proxy/audit.ts';
import { readBody, resolvePublic, upstreamRequest } from '../proxy/upstream.ts';
import { runSlack, SLACK_HOST, type SlackCall, slackRequest, slackResult } from './slack.ts';

/** Who asks, as the sandbox's registration says; nothing in a request can change it. */
export interface Caller {
  task: string;
  agent: string;
  /** Set when the sandbox's registration ends. */
  removed: boolean;
  ask: ReadonlySet<string>;
  access: { levels: Readonly<Record<string, string>> };
}

const LINE_MAX = 64 * 1024;
const READ_TIMEOUT_MS = 30_000;
const CONNECTIONS_MAX = 16;
const ANSWER_MAX = 8 * 1024 * 1024;
/** A held write answers late; blanks before the JSON keep the agent's tool waiting for it. */
const KEEPALIVE_MS = 30_000;
const DAILY_WRITES = 200;
const REQUEST_ID = /^[0-9a-f]{32}$/;
const REQUEST_IDS_MAX = 10_000;

type Mode = 'auto' | 'ask';

/**
 * Connectors an agent uses through tools, not with a placeholder: the services process does the
 * work and answers with the result, so there is no request of the agent's to put a token in.
 * Each sandbox has a socket of its own per connector, which says who is asking. One JSON line
 * each way, as the services of a remote server speak it.
 */
export class ConnectorServices {
  private modes: Partial<Record<ServiceConnector, Mode>> = {};
  private readonly used = new Set<string>();
  private writes = { day: '', count: 0 };

  constructor(
    private readonly deps: {
      credentials: CredentialStore;
      approvals: Approvals;
      audit: Audit;
      /** Where the authorization modes are kept; in memory only without it. */
      modesFile?: string;
      keepaliveMs?: number;
      /** Tests point Slack at a local server. */
      network?: {
        resolve?: (host: string) => Promise<{ address: string | null; reason: string | null }>;
        port?: (host: string, port: number) => number;
        ca?: string;
      };
    },
  ) {
    if (!deps.modesFile || !existsSync(deps.modesFile)) return;
    try {
      const saved = JSON.parse(readFileSync(deps.modesFile, 'utf8')) as Record<string, unknown>;
      for (const id of SERVICE_CONNECTORS) if (saved[id] !== 'auto') this.modes[id] = 'ask';
    } catch {
      // Unreadable: the careful mode, until the user sets one again.
      for (const id of SERVICE_CONNECTORS) this.modes[id] = 'ask';
    }
  }

  // ── for the user, over the control socket ────────────────

  rules(): Record<ServiceConnector, Mode> {
    return Object.fromEntries(
      SERVICE_CONNECTORS.map((id) => [id, this.modes[id] ?? 'auto']),
    ) as Record<ServiceConnector, Mode>;
  }

  setMode(id: ServiceConnector, mode: Mode): Record<ServiceConnector, Mode> {
    const rules = { ...this.rules(), [id]: mode };
    const file = this.deps.modesFile;
    if (file) {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(`${file}.new`, `${JSON.stringify(rules)}\n`, { mode: 0o600 });
      renameSync(`${file}.new`, file);
    }
    this.modes = rules;
    return rules;
  }

  /** Asks Slack whose token it is, and keeps the workspace's name as the account label. */
  async probe(id: ServiceConnector): Promise<{ account: string }> {
    const { team } = slackResult(
      await this.slack(this.deps.credentials.serviceToken(id))('GET', '/api/auth.test', null),
    );
    if (typeof team !== 'string' || !team || team.length > 200)
      throw new ControlError('PROBE_FAILED');
    this.deps.credentials.setAccount(id, team);
    return { account: team };
  }

  /** Removes the token here first, then revokes it at Slack; says so when that did not work. */
  async disconnect(id: ServiceConnector): Promise<{ revoked: boolean }> {
    const token = this.deps.credentials.serviceToken(id);
    this.deps.credentials.remove(id);
    const revoked = await this.slack(token)('GET', '/api/auth.revoke', null).then(
      (answer) => answer.revoked === true,
      () => false,
    );
    this.deps.audit.row({ event: 'service.disconnect', service: id, revoked });
    if (!revoked) throw new ControlError('REMOVED_HERE_BUT_NOT_REVOKED');
    return { revoked };
  }

  // ── for a sandbox ────────────────────────────────────────

  /** A listener for one sandbox and connector; the caller tracks and ends its connections. */
  listener(id: ServiceConnector, caller: Caller): Server {
    const server = createServer({ allowHalfOpen: true }, (socket) =>
      this.serve(id, caller, socket),
    );
    server.maxConnections = CONNECTIONS_MAX;
    return server;
  }

  private serve(id: ServiceConnector, caller: Caller, socket: Socket): void {
    let buffer = Buffer.alloc(0);
    let asked = false;
    const answer = (value: object) => void socket.end(`${JSON.stringify(value)}\n`);
    socket.on('error', () => {});
    socket.setTimeout(READ_TIMEOUT_MS, () => {
      if (!asked) socket.destroy();
    });
    socket.on('end', () => {
      if (!asked) socket.destroy();
    });
    socket.on('data', (chunk: Buffer) => {
      if (asked) return;
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf(0x0a);
      if (end < 0 && buffer.length <= LINE_MAX) return;
      asked = true;
      if (end < 0 || end > LINE_MAX) return answer({ ok: false, error: 'BAD_REQUEST' });
      const alive = setInterval(() => {
        if (!socket.destroyed) socket.write(' ');
      }, this.deps.keepaliveMs ?? KEEPALIVE_MS);
      this.handle(id, caller, buffer.subarray(0, end).toString('utf8'), () => socket.destroyed)
        .then(
          (result) => answer({ ok: true, result }),
          (err: unknown) =>
            answer({
              ok: false,
              error:
                err instanceof ControlError
                  ? err.code
                  : ((err as { code?: string }).code?.match(/^VAULT_[A-Z_]+$/)?.[0] ??
                    'SERVICE_FAILED'),
            }),
        )
        .finally(() => clearInterval(alive));
    });
  }

  private async handle(
    id: ServiceConnector,
    caller: Caller,
    line: string,
    gone: () => boolean,
  ): Promise<object> {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new ControlError('BAD_REQUEST');
    }
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new ControlError('BAD_REQUEST');
    const { op, request_id: requestId, ...params } = value as Record<string, unknown>;
    const { task, agent } = caller;
    const row = (decision: string) =>
      this.deps.audit.row({
        event: 'service',
        service: id,
        op: String(op).slice(0, 40),
        task,
        agent,
        decision,
      });
    let decision = 'refused';
    try {
      const request = slackRequest(op, params);
      const write = request.op === 'post';
      if (write) {
        if (caller.access.levels[id]) throw new ControlError('READ_ONLY_TASK');
        if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId))
          throw new ControlError('BAD_REQUEST_ID');
        // One id is one write, whatever became of it.
        if (this.used.has(requestId)) throw new ControlError('REQUEST_ID_CONFLICT');
        if (this.used.size >= REQUEST_IDS_MAX) this.used.clear();
        this.used.add(requestId);
        // Not after the user was asked: without a token there is nothing to approve.
        this.deps.credentials.serviceToken(id);
        if (caller.ask.has(id) || this.rules()[id] === 'ask') {
          const outcome = await this.deps.approvals.ask({
            task,
            agent,
            connector: id,
            operation: `${id}.${request.op}`,
            host: SLACK_HOST,
            summary: JSON.stringify(request.params, null, 2),
            reason: `${id} writes ask for approval`,
          });
          if (outcome !== 'approved')
            throw new ControlError(
              outcome === 'timeout' ? 'APPROVAL_TIMEOUT' : 'DENIED_BY_THE_USER',
            );
        }
      } else if (requestId !== undefined) throw new ControlError('BAD_REQUEST');
      // Ended while the user was asked: approving it must not act for a task that is gone.
      if (caller.removed || gone()) throw new ControlError('TASK_ENDED');
      const token = this.deps.credentials.serviceToken(id);
      if (write) this.countWrite();
      decision = write ? 'write' : 'read';
      return await runSlack(request, this.slack(token));
    } finally {
      row(decision);
    }
  }

  private countWrite(): void {
    const day = new Date().toISOString().slice(0, 10);
    if (this.writes.day !== day) this.writes = { day, count: 0 };
    if (this.writes.count >= DAILY_WRITES) throw new ControlError('DAILY_WRITE_LIMIT');
    this.writes.count++;
  }

  private slack(token: string): SlackCall {
    const { network } = this.deps;
    return async (method, path, body) => {
      const { address } = await (network?.resolve ?? resolvePublic)(SLACK_HOST);
      if (!address) throw new ControlError('PROVIDER_UNREACHABLE');
      const data = body === null ? null : Buffer.from(JSON.stringify(body));
      // Once a write was sent, only Slack's answer says whether it happened.
      const lost = () =>
        new ControlError(method === 'POST' ? 'WRITE_EXECUTION_UNKNOWN' : 'PROVIDER_UNREACHABLE');
      let status: number;
      let text: string;
      try {
        const response = await upstreamRequest({
          address,
          host: SLACK_HOST,
          port: network?.port?.(SLACK_HOST, 443) ?? 443,
          ca: network?.ca,
          tls: true,
          method,
          path,
          headers: {
            host: SLACK_HOST,
            authorization: `Bearer ${token}`,
            'user-agent': 'anchi',
            ...(data
              ? {
                  'content-type': 'application/json; charset=utf-8',
                  'content-length': String(data.length),
                }
              : {}),
          },
          body: data,
          timeoutMs: 20_000,
        });
        status = response.status;
        text = (await readBody(response.body, ANSWER_MAX)).toString('utf8');
      } catch {
        throw lost();
      }
      if (status === 429) throw new ControlError('PROVIDER_RATE_LIMITED');
      if (status >= 500) throw lost();
      try {
        const value: unknown = JSON.parse(text);
        if (value && typeof value === 'object' && !Array.isArray(value))
          return value as Record<string, unknown>;
      } catch {
        // Not JSON.
      }
      throw method === 'POST' ? lost() : new ControlError('PROVIDER_REJECTED');
    };
  }
}
