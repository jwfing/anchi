import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { createServer as createHttpServer, request, type Server } from 'node:http';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { requestSchema } from '../src/control/protocol.ts';
import { CredentialStore } from '../src/credentials/store.ts';
import { Approvals, APPROVALS_PER_TASK_MAX } from '../src/proxy/approvals.ts';
import { Audit } from '../src/proxy/audit.ts';
import { CertificateAuthority } from '../src/proxy/ca.ts';
import { HostProxy, type SandboxRegistration, SANDBOXES_MAX } from '../src/proxy/proxy.ts';
import { Vault } from '../src/vault/store.ts';

const GITHUB = `ghp_${'t'.repeat(36)}`;
const CLAUDE = `sk-ant-oat01-${'c'.repeat(60)}`;
const jwt = (claims: object) =>
  `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${'s'.repeat(80)}`;
const codexToken = (exp: number, account = 'acct-1') =>
  jwt({ exp, 'https://api.openai.com/auth': { chatgpt_account_id: account } });
const STS = 'sts.us-west-2.amazonaws.com';
const HOSTS = [
  STS,
  'api.github.com',
  'api.anthropic.com',
  'chatgpt.com',
  'platform.claude.com',
  'example.com',
];
const placeholder = { authorization: 'Bearer anchi-placeholder' };

// Unix socket paths are short: macOS caps them at 104 bytes.
const root = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'asb-'));
let seen: { host: string; url: string; authorization?: string; account?: string }[] = [];
/** The proxy's own question who the GitHub token belongs to: kept apart from the sandboxes'. */
let asked: string[] = [];
let account: (answer: (body: string) => void) => void;
let tls: Server;
let plain: Server;
let proxy: HostProxy;
let approvals: Approvals;
let credentials: CredentialStore;
let ca: CertificateAuthority;
let audit: Audit;

const port = (server: Server) => (server.address() as { port: number }).port;

/** One request the way a sandbox sends it: CONNECT on its own socket, TLS, HTTP. */
function via(
  socketPath: string,
  host: string,
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    port?: number;
    upgrade?: boolean;
  } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const tunnel = request({
      socketPath,
      method: 'CONNECT',
      path: `${host}:${options.port ?? 443}`,
      headers: { host },
    });
    tunnel.on('error', reject);
    tunnel.on('connect', (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        return resolve({ status: response.statusCode!, body: 'refused at CONNECT' });
      }
      const req = httpsRequest(
        {
          host,
          path,
          method: options.method ?? 'GET',
          headers: {
            host,
            ...options.headers,
            connection: options.upgrade ? 'Upgrade' : 'close',
          },
          createConnection: () =>
            tlsConnect({ socket: socket as Socket, servername: host, ca: ca.certificate() }),
        },
        (res) => {
          let body = '';
          res.on('data', (c: Buffer) => (body += c.toString()));
          res.on('end', () => resolve({ status: res.statusCode!, body }));
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.end(options.body);
    });
    tunnel.end();
  });
}

const spec = (task: string, more: Partial<SandboxRegistration> = {}): SandboxRegistration => ({
  task,
  agent: `${task}-agent`,
  runtime: 'claude',
  connectors: [],
  ask: [],
  high_risk_disabled: [],
  egress: null,
  ...more,
});
const awsUntil = (expires_at: number) =>
  credentials.importAws({
    access_key_id: 'ASIAIOSFODNN7EXAMPLE',
    secret_access_key: 'x'.repeat(40),
    session_token: 's'.repeat(20),
    region: 'us-west-2',
    expires_at,
  });
const sts = (socket: string) =>
  via(socket, STS, '/?Action=GetCallerIdentity&Version=2011-06-15', {
    headers: {
      authorization:
        'AWS4-HMAC-SHA256 Credential=AKIAANCHIPLACEHOLDER/20261227/us-west-2/sts/aws4_request, SignedHeaders=host, Signature=00',
      'x-amz-date': '20261227T000000Z',
    },
  });
const rows = () =>
  readFileSync(audit.file, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>);

beforeAll(async () => {
  execFileSync(
    'openssl',
    [
      ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=upstream'],
      ...['-keyout', join(root, 'up.key'), '-out', join(root, 'up.pem')],
      ...['-addext', `subjectAltName=${HOSTS.map((h) => `DNS:${h}`).join(',')}`],
    ],
    { stdio: 'ignore' },
  );
  const answer: Parameters<typeof createHttpServer>[1] = (req, res) => {
    if (req.url === '/user' && req.headers['user-agent'] === 'anchi-egress-verify') {
      asked.push(String(req.headers.authorization));
      return account((body) => res.end(body));
    }
    seen.push({
      host: String(req.headers.host),
      url: req.url!,
      authorization: req.headers.authorization,
      account: req.headers['chatgpt-account-id'] as string | undefined,
    });
    if (req.url === '/hang') return void res.write('.');
    req.resume().on('end', () => res.end('ok'));
  };
  tls = createHttpsServer(
    { key: readFileSync(join(root, 'up.key')), cert: readFileSync(join(root, 'up.pem')) },
    answer,
  );
  plain = createHttpServer(answer);
  for (const s of [tls, plain])
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  ca = new CertificateAuthority(join(root, 'ca'));
  await ca.ensure();
}, 60_000);
afterAll(() => {
  for (const s of [tls, plain]) {
    s.closeAllConnections();
    s.close();
  }
});

beforeEach(() => {
  seen = [];
  asked = [];
  account = (answer) => answer('not an account');
  const vault = new Vault(mkdtempSync(join(root, 'v-')));
  vault.unlock(Buffer.alloc(32, 'k').toString('base64'));
  credentials = new CredentialStore(vault);
  credentials.importToken('github', GITHUB);
  credentials.importClaude(CLAUDE);
  approvals = new Approvals(60);
  audit = new Audit(join(mkdtempSync(join(root, 'a-')), 'audit.jsonl'));
  proxy = new HostProxy({
    ca,
    audit,
    approvals,
    credentials,
    settings: () => ({ high_risk_disabled: [], approval_timeout_s: 60 }),
    log: () => {},
    sandboxDir: join(root, 'sb'),
    network: {
      resolve: async () => ({ address: '127.0.0.1', reason: null }),
      port: (_h, p) => (p === 443 ? port(tls) : p === 80 ? port(plain) : p),
      ca: readFileSync(join(root, 'up.pem'), 'utf8'),
    },
  });
});
afterEach(() => proxy.stop());

describe('sandbox registrations', () => {
  it('answers a WebSocket with 426, on which Codex uses HTTPS at once, and sends nothing on', async () => {
    // The proxy answers the same whatever the runtime.
    const { socket } = await proxy.registerSandbox(spec('codex'));
    const answer = await via(socket, 'chatgpt.com', '/backend-api/codex/responses', {
      headers: {
        ...placeholder,
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': Buffer.alloc(16).toString('base64'),
      },
      upgrade: true,
    });
    expect(answer).toEqual({ status: 426, body: 'anchi: no WebSocket on a terminated host\n' });
    expect(seen).toEqual([]);
  });

  it('holds a sandbox to its access level, and refuses one it cannot enforce', async () => {
    const { socket } = await proxy.registerSandbox(
      spec('rev', {
        connectors: ['github'],
        access: { github: 'comment' },
        comment_on: 'acme/app#12',
      }),
    );
    const post = (path: string, body: string) =>
      via(socket, 'api.github.com', path, { method: 'POST', headers: placeholder, body });
    expect((await via(socket, 'api.github.com', '/user', { headers: placeholder })).status).toBe(
      200,
    );
    expect((await post('/repos/acme/app/issues/12/comments', '{"body":"x"}')).status).toBe(200);
    seen = [];
    expect((await post('/repos/acme/app/issues/13/comments', '{"body":"x"}')).status).toBe(403);
    expect((await post('/repos/acme/app/pulls/12/reviews', '{"event":"APPROVE"}')).status).toBe(
      403,
    );
    expect(seen).toEqual([]);
    expect(rows().at(-1)).toMatchObject({ decision: 'deny:access', task: 'rev' });
    for (const bad of [
      { connectors: [], access: { github: 'read' } },
      { connectors: ['github'], access: { github: 'comment' } },
      { connectors: ['linear'], access: { linear: 'comment' }, comment_on: 'acme/app#12' },
    ] as Partial<SandboxRegistration>[])
      await expect(proxy.registerSandbox(spec('bad', bad))).rejects.toThrow('BAD_ACCESS');
  });

  it('gives each sandbox its own grants, whatever it says about itself', async () => {
    const dev = await proxy.registerSandbox(spec('dev', { connectors: ['github'] }));
    const review = await proxy.registerSandbox(spec('review'));
    expect(dev.identifiers).toEqual({ claude_kind: 'oauth' });
    expect(statSync(dev.socket).mode & 0o777).toBe(0o600);
    const headers = { ...placeholder, 'x-anchi-task': 'dev', 'proxy-authorization': 'Basic ZGV2' };
    await via(dev.socket, 'api.github.com', '/user', { headers });
    await via(review.socket, 'api.github.com', '/user', { headers });
    expect(seen.map((s) => s.authorization)).toEqual([`Bearer ${GITHUB}`, headers.authorization]);
    const decided = rows().filter((r) => r.path === '/user');
    expect(decided.map((r) => [r.task, r.agent, r.decision])).toEqual([
      ['dev', 'dev-agent', 'inject'],
      ['review', 'review-agent', 'pass:not-granted'],
    ]);
    expect(proxy.listSandboxes().map((s) => s.task)).toEqual(['dev', 'review']);
  });

  it('sends nothing with AWS credentials that ended, and says which task needs them', async () => {
    awsUntil(Date.now() - 1);
    const { socket } = await proxy.registerSandbox(spec('ops', { connectors: ['aws'] }));
    const events: string[] = [];
    approvals.watch((line) => events.push(line));
    const answer = await sts(socket);
    expect(answer).toMatchObject({ status: 502 });
    expect(answer.body).toContain('AWS_LOGIN_EXPIRED');
    expect(seen).toEqual([]);
    expect(events.map((e) => JSON.parse(e) as object)).toContainEqual({
      type: 'unavailable',
      task: 'ops',
      connector: 'aws',
      code: 'AWS_LOGIN_EXPIRED',
    });
  });

  it('uses no credential a moment after it ended or was removed', async () => {
    const { socket } = await proxy.registerSandbox(spec('dev', { connectors: ['github'] }));
    const get = () => via(socket, 'api.github.com', '/user', { headers: placeholder });
    expect((await get()).status).toBe(200);
    credentials.remove('github');
    expect((await get()).status).toBe(502);
    credentials.importToken('github', GITHUB);
    expect((await get()).status).toBe(200);
    // One read before it ended must not let the next one through.
    awsUntil(Date.now() + 700);
    const { socket: ops } = await proxy.registerSandbox(spec('ops', { connectors: ['aws'] }));
    expect((await sts(ops)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 750));
    expect((await sts(ops)).body).toContain('AWS_LOGIN_EXPIRED');
    expect(seen.length).toBe(3);
  });

  it('says whose account GitHub is linked to, asking once per token', async () => {
    account = (answer) => answer('{"login":"octo","id":42,"name":"Octo <b> Cat"}');
    const who = { github_login: 'octo', github_id: '42', github_name: 'Octo b Cat' };
    const github = { connectors: ['github'] as SandboxRegistration['connectors'] };
    expect((await proxy.registerSandbox(spec('one'))).identifiers).toEqual({
      claude_kind: 'oauth',
    });
    expect(asked).toEqual([]);
    for (const task of ['two', 'three'])
      expect((await proxy.registerSandbox(spec(task, github))).identifiers).toMatchObject(who);
    expect(asked).toEqual([`Bearer ${GITHUB}`]);
    const other = `ghp_${'o'.repeat(36)}`;
    credentials.importToken('github', other);
    account = (answer) => answer('{"login":"$(id)","id":42}');
    expect((await proxy.registerSandbox(spec('four', github))).identifiers).toEqual({
      claude_kind: 'oauth',
    });
    expect(asked.at(-1)).toBe(`Bearer ${other}`);
    expect(readFileSync(audit.file, 'utf8')).not.toContain('octo');
  });

  it('does not report a sandbox that was removed while GitHub was asked', async () => {
    let release = () => {};
    const reached = new Promise<void>((resolve) => {
      account = (answer) => {
        release = () => answer('{"login":"octo","id":42}');
        resolve();
      };
    });
    const pending = proxy.registerSandbox(spec('gone', { connectors: ['github'] }));
    const refused = expect(pending).rejects.toThrow('SANDBOX_ENDED');
    await reached;
    await proxy.unregisterSandbox('gone');
    release();
    await refused;
  });

  it('records what a sandbox may do', async () => {
    await proxy.registerSandbox(
      spec('rev', { connectors: ['github'], access: { github: 'comment' }, comment_on: 'a/b#7' }),
    );
    expect(rows().at(-1)).toMatchObject({
      event: 'register',
      access: { github: 'comment' },
      comment_on: 'a/b#7',
    });
  });

  it('injects the login of its own runtime only', async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    credentials.importCodex(codexToken(exp), 'acct-1');
    const claude = await proxy.registerSandbox(spec('a'));
    const codex = await proxy.registerSandbox(spec('b', { runtime: 'codex' }));
    expect(codex.identifiers).toEqual({ codex_account_id: 'acct-1' });
    for (const s of [claude, codex])
      for (const [host, path] of [
        ['api.anthropic.com', '/v1/messages'],
        ['chatgpt.com', '/backend-api/codex/responses'],
      ] as const)
        await via(s.socket, host, path, { method: 'POST', headers: placeholder, body: '{}' });
    expect(seen.map((s) => s.authorization)).toEqual([
      `Bearer ${CLAUDE}`,
      placeholder.authorization,
      placeholder.authorization,
      `Bearer ${codexToken(exp)}`,
    ]);
    expect(seen[3]!.account).toBe('acct-1');
    expect(readFileSync(audit.file, 'utf8')).not.toContain(CLAUDE);
  });

  it('reads all of its traffic: alerts on foreign credentials, refuses token exchange', async () => {
    const { socket } = await proxy.registerSandbox(spec('dev'));
    const events: string[] = [];
    approvals.watch((line) => events.push(line));
    await via(socket, 'example.com', '/x', { headers: { authorization: 'Bearer stolen' } });
    expect(events.map((e) => JSON.parse(e) as object)).toContainEqual(
      expect.objectContaining({ type: 'credential', task: 'dev', host: 'example.com' }),
    );
    const exchange = await via(socket, 'platform.claude.com', '/v1/oauth/token', {
      method: 'POST',
      body: '{}',
    });
    expect(exchange.status).toBe(403);
    expect((await via(socket, 'example.com', '/', { port: 22 })).status).toBe(403);
    expect(seen.map((s) => s.host)).toEqual(['example.com']);
  });

  it('keeps to the egress list, and to the hosts its runtime needs', async () => {
    const { socket } = await proxy.registerSandbox(spec('dev', { egress: ['api.github.com'] }));
    expect((await via(socket, 'example.com', '/')).status).toBe(403);
    expect((await via(socket, 'api.anthropic.com', '/v1/models')).status).toBe(200);
  });

  it('never sends a credential without TLS', async () => {
    const { socket } = await proxy.registerSandbox(spec('dev', { connectors: ['github'] }));
    const status = await new Promise((resolve, reject) => {
      request(
        {
          socketPath: socket,
          path: 'http://api.github.com/user',
          headers: { host: 'api.github.com', ...placeholder },
        },
        (res) => resolve(res.resume().statusCode),
      )
        .on('error', reject)
        .end();
    });
    expect(status).toBe(403);
    expect(seen).toEqual([]);
  });

  it('ends open connections and held writes with the registration', async () => {
    const dev = await proxy.registerSandbox(
      spec('dev', { connectors: ['github'], ask: ['github'] }),
    );
    const other = await proxy.registerSandbox(spec('other'));
    const hanging = via(dev.socket, 'example.com', '/hang').catch(() => 'cut');
    const kept = via(other.socket, 'example.com', '/hang').catch(() => 'cut');
    const held = via(dev.socket, 'api.github.com', '/repos/o/r/issues', {
      method: 'POST',
      headers: placeholder,
      body: '{}',
    }).catch(() => 'cut');
    await expect.poll(() => approvals.pending.size).toBe(1);
    await expect.poll(() => seen.length).toBe(2);
    const [id] = [...approvals.pending.keys()];
    await proxy.unregisterSandbox('dev');
    expect(await Promise.all([hanging, held])).toEqual(['cut', 'cut']);
    expect(() => approvals.decide(id!, true)).toThrow('UNKNOWN_APPROVAL');
    expect(seen.length).toBe(2);
    expect(existsSync(dev.socket)).toBe(false);
    await expect(
      new Promise((resolve, reject) =>
        connect(dev.socket).on('connect', resolve).on('error', reject),
      ),
    ).rejects.toThrow();
    expect(await Promise.race([kept, new Promise((r) => setTimeout(r, 50, 'open'))])).toBe('open');
    expect(await proxy.unregisterSandbox('dev')).toEqual({ removed: false });
  });

  it('refuses a task that is taken, reserved, or one too many', async () => {
    await proxy.registerSandbox(spec('t0'));
    await expect(proxy.registerSandbox(spec('t0'))).rejects.toThrow('SANDBOX_EXISTS');
    await expect(proxy.registerSandbox(spec('host'))).rejects.toThrow('BAD_TASK');
    await expect(proxy.registerSandbox(spec('x', { ask: ['github'] }))).rejects.toThrow(
      'BAD_APPROVALS',
    );
    for (let i = 1; i < SANDBOXES_MAX; i++) await proxy.registerSandbox(spec(`t${i}`));
    await expect(proxy.registerSandbox(spec('more'))).rejects.toThrow('TOO_MANY_SANDBOXES');
  });

  it('validates names at the control socket', () => {
    const base = { op: 'sandbox.register', token: 'a'.repeat(64), ...spec('dev') };
    expect(requestSchema.safeParse(base).success).toBe(true);
    for (const bad of [
      { task: '../x' },
      { agent: 'A b' },
      { runtime: 'hermes' },
      { connectors: ['claude'] },
      { extra: 1 },
    ])
      expect(requestSchema.safeParse({ ...base, ...bad }).success).toBe(false);
  });
});

describe('runtime logins', () => {
  it('refuses a registration without a usable login', async () => {
    await expect(proxy.registerSandbox(spec('c', { runtime: 'codex' }))).rejects.toThrow(
      'CODEX_NOT_CONFIGURED',
    );
    credentials.removeRuntime('claude');
    await expect(proxy.registerSandbox(spec('d'))).rejects.toThrow('CLAUDE_NOT_CONFIGURED');
    expect(proxy.listSandboxes()).toEqual([]);
  });

  it('refuses expired, foreign and placeholder tokens', () => {
    const now = Date.now() / 1000;
    expect(() => credentials.importClaude(CLAUDE, now)).toThrow('EXPIRED');
    expect(() =>
      credentials.importClaude(`sk-ant-oat01-anchi-placeholder-${'0'.repeat(40)}`),
    ).toThrow('CLAUDE_TOKEN_REQUIRED');
    expect(() => credentials.importCodex(codexToken(now), 'acct-1')).toThrow('EXPIRED');
    expect(() => credentials.importCodex(codexToken(now + 3600, 'other'), 'acct-1')).toThrow(
      'CODEX_TOKEN_REQUIRED',
    );
  });
});

it('does not let one task fill the approvals queue', async () => {
  const item = {
    agent: 'a',
    connector: 'github',
    operation: '',
    host: '',
    summary: '',
    reason: '',
  };
  for (let i = 0; i < APPROVALS_PER_TASK_MAX; i++) void approvals.ask({ task: 'dev', ...item });
  expect(await approvals.ask({ task: 'dev', ...item })).toBe('denied');
  void approvals.ask({ task: 'other', ...item });
  expect(approvals.pending.size).toBe(APPROVALS_PER_TASK_MAX + 1);
  approvals.drop('dev');
  approvals.drop('other');
});
