import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { type IncomingMessage, request } from 'node:http';
import {
  createServer as createHttpsServer,
  request as httpsRequest,
  type Server,
} from 'node:https';
import { connect, createServer, type Server as NetServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { serveEgressRelay } from '../../daemon/src/egress-relay.ts';
import { CredentialStore } from '../../host-services/src/credentials/store.ts';
import { Approvals } from '../../host-services/src/proxy/approvals.ts';
import { Audit } from '../../host-services/src/proxy/audit.ts';
import { CertificateAuthority } from '../../host-services/src/proxy/ca.ts';
import { HostProxy, type SandboxRegistration } from '../../host-services/src/proxy/proxy.ts';
import { Vault } from '../../host-services/src/vault/store.ts';
import { connectTarget, isFetch } from '../src/direct.ts';
import { startSandboxRelay } from '../src/relay.ts';

// The real proxy and both ends of the real relay; only GitHub and the other sites are stand-ins.
const HOST_TOKEN = `ghp_${'h'.repeat(36)}`;
const PLACEHOLDER = 'instabox-placeholder';
const REFS = '/acme/app.git/info/refs?service=git-upload-pack';
const PACK = '/acme/app.git/git-upload-pack';
const PUSH = '/acme/app.git/git-receive-pack';
const root = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'adg-'));
const pem = (name: string) => readFileSync(join(root, `${name}.pem`), 'utf8');
const basic = (token: string) =>
  `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;

interface Seen {
  by: 'direct' | 'host';
  method: string;
  url: string;
  authorization?: string;
  body: string;
}
let seen: Seen[];
/** What the stand-in answers a request that came straight from the sandbox machine. */
let directStatus: number;
let direct: Server;
let viaHost: Server;
let ca: CertificateAuthority;
let proxy: HostProxy;
let audit: Audit;
let cleanup: (() => void)[];

const portOf = (s: NetServer) => (s.address() as { port: number }).port;
const listen = (s: NetServer) =>
  new Promise<void>((resolve) => void s.listen(0, '127.0.0.1', () => resolve()));
const rows = () =>
  readFileSync(audit.file, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>);

function certificate(name: string, hosts: string[]) {
  execFileSync(
    'openssl',
    [
      ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${name}`],
      ...['-keyout', join(root, `${name}-key.pem`), '-out', join(root, `${name}.pem`)],
      ...['-addext', `subjectAltName=${hosts.map((h) => `DNS:${h}`).join(',')}`],
    ],
    { stdio: 'ignore' },
  );
}

beforeAll(async () => {
  certificate('up', ['github.com', 'registry.npmjs.org']);
  certificate('leaf', ['github.com']);
  const site = (by: Seen['by']) =>
    createHttpsServer({ key: pem('up-key'), cert: pem('up') }, (req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        const { authorization } = req.headers;
        seen.push({ by, method: req.method!, url: req.url!, authorization, body });
        res.statusCode = by === 'direct' ? directStatus : 200;
        res.end(`from ${by}`);
      });
    });
  direct = site('direct');
  viaHost = site('host');
  await Promise.all([listen(direct), listen(viaHost)]);
  ca = new CertificateAuthority(join(root, 'ca'));
  await ca.ensure();
}, 60_000);
afterAll(() => {
  direct.close();
  viaHost.close();
});

beforeEach(() => {
  seen = [];
  cleanup = [];
  directStatus = 200;
  const vault = new Vault(mkdtempSync(join(root, 'v-')));
  vault.unlock(Buffer.alloc(32, 'k').toString('base64'));
  const credentials = new CredentialStore(vault);
  credentials.importToken('github', HOST_TOKEN);
  credentials.importClaude(`sk-ant-oat01-${'c'.repeat(60)}`);
  audit = new Audit(join(mkdtempSync(join(root, 'a-')), 'audit.jsonl'));
  proxy = new HostProxy({
    ca,
    audit,
    approvals: new Approvals(60),
    credentials,
    settings: () => ({ high_risk_disabled: [], approval_timeout_s: 60 }),
    log: () => {},
    sandboxDir: join(root, 'sb'),
    network: {
      resolve: async () => ({ address: '127.0.0.1', reason: null }),
      port: () => portOf(viaHost),
      ca: pem('up'),
    },
  });
});
afterEach(async () => {
  for (const fn of cleanup) fn();
  await proxy.stop();
});

async function sandbox(
  more: Partial<SandboxRegistration> = {},
  resolve = async () => ({ address: '127.0.0.1' as string | null, reason: null as string | null }),
): Promise<string> {
  const { socket } = await proxy.registerSandbox({
    task: 'dev',
    agent: 'dev-agent',
    runtime: 'claude',
    connectors: ['github'],
    ask: [],
    high_risk_disabled: [],
    egress: null,
    ...more,
  } as SandboxRegistration);
  let far!: (s: Socket) => void;
  const accepted = new Promise<Socket>((done) => (far = done));
  const line = createServer(far);
  await listen(line);
  const near = connect(portOf(line), '127.0.0.1');
  await new Promise((done) => near.once('connect', done));
  const host = serveEgressRelay(near, () => connect({ path: socket, allowHalfOpen: true }));
  const dir = mkdtempSync(join(root, 'r-'));
  await startSandboxRelay(await accepted, dir, [], {
    cert: pem('leaf'),
    key: pem('leaf-key'),
    proxyCa: ca.certificate(),
    token: PLACEHOLDER,
    github: { host: '127.0.0.1', port: portOf(direct), ca: pem('up') },
    resolve,
    port: portOf(direct),
  });
  await host.ready;
  cleanup.push(() => {
    host.close();
    line.close();
  });
  return join(dir, 'proxy.sock');
}

/** One request as a program in the container sends it; `trusts` is the CA it ends up seeing. */
function send(
  socketPath: string,
  path: string,
  options: {
    host?: string;
    agent?: string;
    method?: string;
    body?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; body: string; issuer?: string }> {
  const { host = 'github.com', agent = 'git/2.39.5', method = 'GET' } = options;
  return new Promise((resolve, reject) => {
    const tunnel = request({
      socketPath,
      method: 'CONNECT',
      path: `${host}:443`,
      headers: { host, 'user-agent': agent },
    });
    tunnel.on('error', reject);
    tunnel.on('connect', (response, socket) => {
      if (response.statusCode !== 200) return resolve({ status: response.statusCode!, body: '' });
      const tls = tlsConnect({
        socket,
        servername: host,
        ca: [ca.certificate(), pem('leaf'), pem('up')],
      });
      const req = httpsRequest(
        {
          path,
          method,
          headers: {
            host,
            authorization: basic('anchi-placeholder'),
            ...options.headers,
            connection: 'close',
          },
          createConnection: () => tls,
        },
        (res: IncomingMessage) => {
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

describe('git fetches', () => {
  it('go straight to GitHub with the read-only placeholder, once the proxy allowed them', async () => {
    const socket = await sandbox();
    expect(await send(socket, REFS)).toEqual({ status: 200, body: 'from direct' });
    expect((await send(socket, PACK, { method: 'POST', body: 'want' })).body).toBe('from direct');
    expect(seen).toEqual([
      { by: 'direct', method: 'GET', url: REFS, authorization: basic(PLACEHOLDER), body: '' },
      { by: 'direct', method: 'POST', url: PACK, authorization: basic(PLACEHOLDER), body: 'want' },
    ]);
    expect(rows().slice(-2)).toEqual([
      expect.objectContaining({ route: 'direct', task: 'dev', decision: 'inject' }),
      expect.objectContaining({ route: 'direct', path: PACK, method: 'POST' }),
    ]);
  });

  it('carry no token when the task has no GitHub', async () => {
    const socket = await sandbox({ connectors: [] });
    expect((await send(socket, REFS)).body).toBe('from direct');
    expect(seen).toEqual([{ by: 'direct', method: 'GET', url: REFS, body: '' }]);
  });

  it.each([401, 404, 500])('go through the host when GitHub answers %i', async (status) => {
    directStatus = status;
    const socket = await sandbox();
    expect((await send(socket, PACK, { method: 'POST', body: 'want' })).body).toBe('from host');
    expect(seen.map((s) => [s.by, s.body, s.authorization])).toEqual([
      ['direct', 'want', basic(PLACEHOLDER)],
      ['host', 'want', basic(HOST_TOKEN)],
    ]);
  });

  it('never leave when the proxy refuses them', async () => {
    const socket = await sandbox({ connectors: [], egress: ['example.com'] });
    expect((await send(socket, REFS)).status).toBe(502);
    expect(seen).toEqual([]);
    expect(rows().at(-1)).toMatchObject({ decision: 'egress-denied', host: 'github.com' });
  });

  it('with a long body go through the host, whole', async () => {
    const socket = await sandbox();
    const body = 'x'.repeat(3 * 1024 * 1024);
    expect((await send(socket, PACK, { method: 'POST', body })).body).toBe('from host');
    expect(seen).toHaveLength(1);
    expect(seen[0]!.body === body).toBe(true);
  });
});

it('sends pushes and everything else for GitHub through the host only', async () => {
  const socket = await sandbox();
  const others: [string, string][] = [
    ['GET', '/acme/app.git/info/refs?service=git-receive-pack'],
    ['GET', `${REFS}&x=1`],
    ['GET', PACK],
    ['GET', '/acme/app/releases/download/v1/a.tgz'],
  ];
  for (const [method, path] of others)
    expect((await send(socket, path, { method })).body, path).toBe('from host');
  // Not git: not even its TLS is opened on the sandbox machine.
  expect((await send(socket, REFS, { agent: 'curl/8' })).body).toBe('from host');
  await send(socket, PUSH, { method: 'POST', body: '0000' });
  expect(seen.filter((s) => s.by === 'direct')).toEqual([]);
});

it('holds a push to the access level of the task as before', async () => {
  const socket = await sandbox({ access: { github: 'read' } });
  expect((await send(socket, REFS)).body).toBe('from direct');
  seen = [];
  expect((await send(socket, PUSH, { method: 'POST', body: '0000' })).status).toBe(403);
  expect(seen).toEqual([]);
});

describe('other sites', () => {
  const npm = { host: 'registry.npmjs.org', agent: 'npm/11' };

  it('are reached directly, and written down', async () => {
    const socket = await sandbox();
    expect((await send(socket, '/left-pad', npm)).body).toBe('from direct');
    expect(rows().at(-1)).toMatchObject({
      event: 'tunnel',
      route: 'direct',
      host: 'registry.npmjs.org',
      task: 'dev',
    });
  });

  it('are reached through the host under an egress list, or when their address is not public', async () => {
    const listed = await sandbox({ egress: ['registry.npmjs.org'] });
    expect((await send(listed, '/a', npm)).body).toBe('from host');
    await proxy.unregisterSandbox('dev');
    const inside = await sandbox({}, async () => ({ address: null, reason: 'non-public' }));
    expect((await send(inside, '/b', npm)).body).toBe('from host');
    expect(seen.map((s) => s.by)).toEqual(['host', 'host']);
  });

  it('do not include a host where a credential may be due, connected or not', async () => {
    const socket = await sandbox({ connectors: [] });
    for (const host of ['api.github.com', 'api.anthropic.com', 'chatgpt.com', 's3.amazonaws.com']) {
      await send(socket, '/', { ...npm, host }).catch(() => {});
      expect(rows().filter((r) => r.host === host && r.route)).toEqual([]);
    }
    expect(seen.filter((s) => s.by === 'direct')).toEqual([]);
  });

  it('are out of reach once the task ended', async () => {
    const socket = await sandbox();
    await proxy.unregisterSandbox('dev');
    await expect(send(socket, '/', npm)).rejects.toThrow();
    await expect(send(socket, REFS).then((r) => r.status)).resolves.toBe(502);
    expect(seen).toEqual([]);
  });
});

it('the proxy answers the question for nothing but a fetch', async () => {
  const socket = await sandbox();
  const ask = { agent: 'curl/8', headers: { 'anchi-direct': '1' } };
  expect((await send(socket, REFS, ask)).status).toBe(204);
  for (const [path, more] of [
    [PUSH, { method: 'POST' }],
    ['/acme/app.git/info/refs?service=git-receive-pack', {}],
    ['/user', { host: 'api.github.com' }],
  ] as [string, object][])
    expect((await send(socket, path, { ...ask, ...more })).status, path).toBe(400);
  expect(seen).toEqual([]);
});

it('recognizes a fetch and a CONNECT strictly', () => {
  expect(isFetch('GET', '/a/b/info/refs?service=git-upload-pack')).toBe(true);
  for (const url of [
    '/a/../info/refs?service=git-upload-pack',
    '/../b/git-upload-pack',
    '/a/b/c/git-upload-pack',
    '/a/b%2f/git-upload-pack',
    '/a/b/info/refs?service=git-receive-pack',
  ])
    expect([isFetch('GET', url), isFetch('POST', url)], url).toEqual([false, false]);
  const head = (line: string) => Buffer.from(`${line} HTTP/1.1\r\nUser-Agent: git/2\r\n\r\n`);
  expect(connectTarget(head('CONNECT GitHub.com.:443'))).toEqual({ host: 'github.com', git: true });
  for (const line of ['CONNECT github.com:22', 'GET http://x/', 'CONNECT [::1]:443'])
    expect(connectTarget(head(line)), line).toBeNull();
  expect(connectTarget(Buffer.concat([head('CONNECT a.b:443'), Buffer.from('x')]))).toBeNull();
  expect(connectTarget(head('CONNECT a.b:443').subarray(0, -2))).toBeNull();
  expect(
    connectTarget(Buffer.concat([head('CONNECT a.b:443'), Buffer.from('x\r\n\r\n')])),
  ).toBeNull();
});
