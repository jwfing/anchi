import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpsServer, type Server } from 'node:https';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestSchema } from '../src/control/protocol.ts';
import { CredentialStore } from '../src/credentials/store.ts';
import { Approvals } from '../src/proxy/approvals.ts';
import { Audit } from '../src/proxy/audit.ts';
import { CertificateAuthority } from '../src/proxy/ca.ts';
import { HostProxy, type SandboxRegistration } from '../src/proxy/proxy.ts';
import { ConnectorServices } from '../src/services/connectors.ts';
import { WriteLedger } from '../src/services/ledger.ts';
import { Vault } from '../src/vault/store.ts';

const TOKEN = `xoxb-${'1'.repeat(40)}`;
// Unix socket paths are short: macOS caps them at 104 bytes.
const root = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'asl-'));
let upstream: Server;
let seen: { method: string; url: string; authorization?: string; body: string }[] = [];
/** What Slack answers next: an object, or a status with an empty body. */
let reply: object | number = { ok: true };
let credentials: CredentialStore;
let approvals: Approvals;
let audit: Audit;
let services: ConnectorServices;
let proxy: HostProxy;
let modesFile: string;
let ledgerFile: string;
let resolve: () => Promise<void>;

beforeAll(async () => {
  execFileSync(
    'openssl',
    [
      ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=upstream'],
      ...['-keyout', join(root, 'up.key'), '-out', join(root, 'up.pem')],
      ...['-addext', 'subjectAltName=DNS:slack.com'],
    ],
    { stdio: 'ignore' },
  );
  upstream = createHttpsServer(
    { key: readFileSync(join(root, 'up.key')), cert: readFileSync(join(root, 'up.pem')) },
    (req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        const { authorization } = req.headers;
        seen.push({ method: req.method!, url: req.url!, authorization, body });
        if (typeof reply === 'number') res.writeHead(reply).end();
        else res.end(JSON.stringify(reply));
      });
    },
  );
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
});
afterAll(() => {
  upstream.closeAllConnections();
  upstream.close();
});

const make = () =>
  new ConnectorServices({
    credentials,
    approvals,
    audit,
    modesFile,
    ledgerFile,
    keepaliveMs: 20,
    network: {
      resolve: async () => {
        await resolve();
        return { address: '127.0.0.1', reason: null };
      },
      port: () => (upstream.address() as { port: number }).port,
      ca: readFileSync(join(root, 'up.pem'), 'utf8'),
    },
  });

beforeEach(() => {
  seen = [];
  reply = { ok: true, ts: '99.1', channel: 'C1' };
  const vault = new Vault(mkdtempSync(join(root, 'v-')));
  vault.unlock(Buffer.alloc(32, 'k').toString('base64'));
  credentials = new CredentialStore(vault);
  credentials.importToken('slack', TOKEN);
  credentials.importClaude(`sk-ant-oat01-${'c'.repeat(60)}`);
  approvals = new Approvals(60);
  const state = mkdtempSync(join(root, 'a-'));
  audit = new Audit(join(state, 'audit.jsonl'));
  modesFile = join(state, 'services.json');
  ledgerFile = join(state, 'writes.sqlite3');
  resolve = async () => {};
  services = make();
  proxy = new HostProxy({
    ca: new CertificateAuthority(join(root, 'ca')),
    audit,
    approvals,
    credentials,
    services,
    settings: () => ({ high_risk_disabled: [], approval_timeout_s: 60 }),
    log: () => {},
    sandboxDir: join(root, 'sb'),
  });
});
afterEach(() => proxy.stop());

const register = (task: string, more: Partial<SandboxRegistration> = {}) =>
  proxy.registerSandbox({
    task,
    agent: `${task}-agent`,
    runtime: 'claude',
    connectors: ['slack'],
    ask: [],
    high_risk_disabled: [],
    egress: null,
    ...more,
  });

/** One line each way, as the tool in the sandbox speaks it; undefined when it is cut. */
function ask(path: string, request: object | string) {
  return new Promise<{ raw: string; ok?: boolean; error?: string; result?: any } | undefined>(
    (resolve) => {
      const socket = connect(path);
      let raw = '';
      socket.on('connect', () =>
        socket.write(`${typeof request === 'string' ? request : JSON.stringify(request)}\n`),
      );
      socket.on('data', (c: Buffer) => (raw += c.toString()));
      socket.on('error', () => {});
      socket.on('close', () => resolve(raw.trim() ? { raw, ...JSON.parse(raw) } : undefined));
    },
  );
}
let ids = 0;
const post = (more: object = {}) => ({
  op: 'post',
  request_id: (++ids).toString(16).padStart(32, '0'),
  channel: 'C1',
  text: 'hello',
  ...more,
});
const rows = () =>
  readFileSync(audit.file, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>);

describe('Slack for sandboxes', () => {
  it('opens a socket for a sandbox with the connector only', async () => {
    const dev = await register('dev');
    expect(Object.keys(dev.services)).toEqual(['slack']);
    expect(statSync(dev.services.slack!).mode & 0o777).toBe(0o600);
    expect((await register('other', { connectors: [] })).services).toEqual({});
    await proxy.unregisterSandbox('dev');
    expect(existsSync(dev.services.slack!)).toBe(false);
  });

  it('refuses what is not one of its operations, and calls nobody', async () => {
    const { slack } = (await register('dev')).services;
    for (const [request, code] of [
      ['not json', 'BAD_REQUEST'],
      ['[]', 'BAD_REQUEST'],
      [{ op: 'delete', channel: 'C1' }, 'OPERATION_DENIED'],
      [{ op: 'constructor' }, 'OPERATION_DENIED'],
      [{ op: 'channels', limit: 5, path: '/api/x' }, 'BAD_REQUEST'],
      [{ op: 'channels', limit: 5, cursor: 'a&types=im' }, 'BAD_CURSOR'],
      [{ op: 'channels', limit: 5, request_id: 'a'.repeat(32) }, 'BAD_REQUEST'],
      [{ op: 'history', channel: 'C1&x=1', limit: 5 }, 'BAD_CHANNEL'],
      [{ op: 'history', channel: 'C1', limit: 51 }, 'BAD_LIMIT'],
      [{ op: 'replies', channel: 'C1', limit: 5 }, 'BAD_THREAD_TS'],
      [post({ text: 'x'.repeat(4001) }), 'BAD_TEXT'],
      [post({ request_id: 'short' }), 'BAD_REQUEST_ID'],
      [post({ agent: 'someone-else' }), 'BAD_REQUEST'],
      ['x'.repeat(70_000), 'BAD_REQUEST'],
    ] as const)
      expect((await ask(slack!, request))?.error, JSON.stringify(request).slice(0, 60)).toBe(code);
    expect(seen).toEqual([]);
  });

  it('reads channels, a history and a thread, shaped and marked untrusted', async () => {
    const { slack } = (await register('dev')).services;
    reply = {
      ok: true,
      channels: [
        { id: 'C1', name: 'general', topic: { value: 'x' } },
        { id: 'C2', name: 'random' },
      ],
      response_metadata: { next_cursor: 'dGVhbQ==' },
    };
    expect((await ask(slack!, { op: 'channels', limit: 5, cursor: 'abc=' }))?.result).toEqual({
      channels: [
        { id: 'C1', name: 'general' },
        { id: 'C2', name: 'random' },
      ],
      untrusted_content: true,
      next_cursor: 'dGVhbQ==',
    });
    expect(new URLSearchParams(seen[0]!.url.split('?')[1]).get('cursor')).toBe('abc=');
    reply = {
      ok: true,
      messages: [{ ts: '1.1', user: 'U1', text: 'x'.repeat(5000), blocks: [], thread_ts: '1.1' }],
      response_metadata: { next_cursor: 'abc=' },
    };
    const history = (await ask(slack!, { op: 'history', channel: 'C1', limit: 5 }))?.result;
    expect(Object.keys(history.messages[0])).toEqual(['ts', 'user', 'text', 'thread_ts']);
    expect(history.messages[0].text.length).toBe(4000);
    // A cut page has no next one: the rest of this one would be skipped unseen.
    expect(history).toMatchObject({ truncated: true, next_cursor: null, untrusted_content: true });
    reply = { ok: true, messages: [1, 2, 3, 4].map((i) => ({ ts: `${i}.1`, text: String(i) })) };
    const thread = await ask(slack!, { op: 'replies', channel: 'C1', thread_ts: '1.1', limit: 2 });
    expect(thread?.result.messages.map((m: { text: string }) => m.text)).toEqual(['1', '2', '3']);
    expect(seen.map((s) => s.url.split('?')[0])).toEqual([
      '/api/users.conversations',
      '/api/conversations.history',
      '/api/conversations.replies',
    ]);
    expect(new URLSearchParams(seen[2]!.url.split('?')[1]).get('ts')).toBe('1.1');
    expect(seen[0]!.authorization).toBe(`Bearer ${TOKEN}`);
    expect(rows().at(-1)).toMatchObject({ event: 'service', op: 'replies', task: 'dev' });
    expect(readFileSync(audit.file, 'utf8')).not.toMatch(/xoxb|thread_ts|"1\.1"/);
  });

  it('keeps an answer within one readable line', async () => {
    const { slack } = (await register('dev')).services;
    reply = { ok: true, messages: Array(50).fill({ ts: '1.1', text: '中'.repeat(2000) }) };
    const answer = await ask(slack!, { op: 'history', channel: 'C1', limit: 50 });
    expect(Buffer.byteLength(answer!.raw)).toBeLessThan(48_000);
    expect(answer!.result.messages.length).toBeGreaterThan(0);
    expect(answer!.result.truncated).toBe(true);
  });

  it('turns failures into fixed codes, and calls a lost write unknown', async () => {
    const { slack } = (await register('dev')).services;
    const read = { op: 'channels', limit: 5 };
    for (const [error, code] of [
      ['not_in_channel', 'NOT_IN_CHANNEL'],
      ['token_revoked', 'REAUTH_REQUIRED'],
      ['constructor', 'PROVIDER_REJECTED'],
    ] as const) {
      reply = { ok: false, error, detail: 'SECRET' };
      const answer = await ask(slack!, read);
      expect(answer?.error).toBe(code);
      expect(answer?.raw).not.toContain('SECRET');
    }
    reply = 429;
    expect((await ask(slack!, read))?.error).toBe('PROVIDER_RATE_LIMITED');
    reply = 502;
    expect((await ask(slack!, read))?.error).toBe('PROVIDER_UNREACHABLE');
    expect((await ask(slack!, post()))?.error).toBe('WRITE_EXECUTION_UNKNOWN');
  });

  it('posts once for one request id', async () => {
    const { slack } = (await register('dev')).services;
    const request = post({ thread_ts: '1.2' });
    expect((await ask(slack!, request))?.result).toEqual({ ts: '99.1', channel: 'C1' });
    expect((await ask(slack!, request))?.error).toBe('REQUEST_ID_CONFLICT');
    expect(seen.map((s) => [s.method, s.url, JSON.parse(s.body)])).toEqual([
      ['POST', '/api/chat.postMessage', { channel: 'C1', text: 'hello', thread_ts: '1.2' }],
    ]);
  });

  it('remembers request ids and the daily limit across a restart', () => {
    const ledger = new WriteLedger(ledgerFile);
    expect(statSync(ledgerFile).mode & 0o777).toBe(0o600);
    const now = Date.now();
    ledger.reserve('slack', 'a', 2, now);
    ledger.reserve('slack', 'b', 2, now);
    ledger.close();
    const again = new WriteLedger(ledgerFile);
    expect(() => again.reserve('slack', 'a', 9, now)).toThrow('REQUEST_ID_CONFLICT');
    expect(() => again.reserve('slack', 'c', 2, now)).toThrow('DAILY_WRITE_LIMIT');
    const later = now + 25 * 3600_000;
    again.reserve('slack', 'c', 2, later);
    // However old, an id is not usable again.
    expect(() => again.reserve('slack', 'a', 2, later)).toThrow('REQUEST_ID_CONFLICT');
    again.close();
  });

  it('refuses a repeated post after the services restarted', async () => {
    const { slack } = (await register('dev')).services;
    const request = post();
    expect((await ask(slack!, request))?.ok).toBe(true);
    const server = make().listener('slack', {
      ...{ task: 'dev', agent: 'dev-agent', removed: false },
      ...{ ask: new Set<string>(), access: { levels: {} } },
    });
    const path = join(root, 'again.sock');
    await new Promise<void>((done) => server.listen(path, done));
    expect((await ask(path, request))?.error).toBe('REQUEST_ID_CONFLICT');
    server.close();
    expect(seen.length).toBe(1);
  });

  it('sends nothing for a task that ended while the address was looked up', async () => {
    let release!: () => void;
    let waiting = false;
    resolve = () => {
      waiting = true;
      return new Promise((done) => (release = done));
    };
    const { slack } = (await register('dev')).services;
    const held = ask(slack!, post());
    await vi.waitFor(() => expect(waiting).toBe(true));
    await proxy.unregisterSandbox('dev');
    release();
    expect(await held).toBeUndefined();
    await vi.waitFor(() => expect(rows().at(-1)).toMatchObject({ event: 'service' }));
    expect(seen).toEqual([]);
  });

  it('refuses every post of a task that may only read', async () => {
    const { slack } = (await register('dev', { access: { slack: 'read' } })).services;
    expect((await ask(slack!, post()))?.error).toBe('READ_ONLY_TASK');
    expect(seen).toEqual([]);
    reply = { ok: true, channels: [] };
    expect((await ask(slack!, { op: 'channels', limit: 5 }))?.ok).toBe(true);
    await expect(register('bad', { access: { slack: 'comment' } })).rejects.toThrow('BAD_ACCESS');
  });

  it('holds a post for the user with its whole text, and sends it only once allowed', async () => {
    const { slack } = (await register('dev', { ask: ['slack'] })).services;
    const text = `${'x'.repeat(3990)}the end`;
    const decide = async (allow: boolean) => {
      const answer = ask(slack!, post({ text }));
      await vi.waitFor(() => expect(approvals.pending.size).toBe(1));
      const { item } = [...approvals.pending.values()][0]!;
      expect(item).toMatchObject({ task: 'dev', agent: 'dev-agent', connector: 'slack' });
      expect(JSON.parse(item.summary)).toEqual({ channel: 'C1', text });
      expect(seen).toEqual([]);
      await new Promise((r) => setTimeout(r, 60));
      approvals.decide(item.id, allow);
      return answer;
    };
    expect((await decide(false))?.error).toBe('DENIED_BY_THE_USER');
    const sent = await decide(true);
    expect(sent?.ok).toBe(true);
    // Blanks came first, so the waiting tool did not give up.
    expect(sent?.raw).toMatch(/^ +\{/);
    expect(seen.length).toBe(1);
  });

  it('sends nothing for a task that ended, or a tool that left, while the user was asked', async () => {
    const { slack } = (await register('dev', { ask: ['slack'] })).services;
    const held = ask(slack!, post());
    await vi.waitFor(() => expect(approvals.pending.size).toBe(1));
    await proxy.unregisterSandbox('dev');
    expect(await held).toBeUndefined();
    expect(approvals.pending.size).toBe(0);

    const again = (await register('two', { ask: ['slack'] })).services.slack!;
    const socket = connect(again);
    socket.on('error', () => {});
    socket.write(`${JSON.stringify(post())}\n`);
    await vi.waitFor(() => expect(approvals.pending.size).toBe(1));
    socket.destroy();
    await new Promise((r) => setTimeout(r, 60));
    approvals.decide([...approvals.pending.keys()][0]!, true);
    await vi.waitFor(() => expect(rows().at(-1)).toMatchObject({ event: 'service', task: 'two' }));
    expect(rows().at(-1)).toMatchObject({ decision: 'refused' });
    expect(seen).toEqual([]);
  });

  it('keeps the user’s mode, and asks when it cannot be read', async () => {
    expect(services.rules()).toEqual({ slack: 'auto' });
    services.setMode('slack', 'ask');
    const { slack } = (await register('dev')).services;
    void ask(slack!, post());
    await vi.waitFor(() => expect(approvals.pending.size).toBe(1));
    expect(make().rules()).toEqual({ slack: 'ask' });
    services.setMode('slack', 'auto');
    expect(make().rules()).toEqual({ slack: 'auto' });
    writeFileSync(modesFile, '{');
    expect(make().rules()).toEqual({ slack: 'ask' });
  });

  it('names the workspace, and removes the token here even when Slack does not answer', async () => {
    reply = { ok: true, team: 'Acme' };
    expect(await services.probe('slack')).toEqual({ account: 'Acme' });
    expect(credentials.status().slack).toMatchObject({ connected: true, account: 'Acme' });
    reply = 500;
    await expect(services.disconnect('slack')).rejects.toThrow('REMOVED_HERE_BUT_NOT_REVOKED');
    expect(credentials.status().slack).toMatchObject({ connected: false });
    const { slack } = (await register('dev', { ask: ['slack'] })).services;
    expect((await ask(slack!, post()))?.error).toBe('NOT_CONNECTED');
    credentials.importToken('slack', TOKEN);
    reply = { ok: true, revoked: true };
    expect(await services.disconnect('slack')).toEqual({ revoked: true });
  });

  it('never gives the token to the proxy, nor the connector to the user’s own sessions', () => {
    expect(() => credentials.egressCredential('slack')).toThrow('UNKNOWN_CONNECTOR');
    const token = 'a'.repeat(64);
    const session = { op: 'register', token, connectors: ['slack'], listen_port: 18180 };
    expect(requestSchema.safeParse(session).success).toBe(false);
    expect(requestSchema.safeParse({ ...session, connectors: ['github'] }).success).toBe(true);
  });
});
