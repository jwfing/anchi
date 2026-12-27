import { spawn } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  GoogleClientSource,
  ServiceAccountStatus,
  ServiceConnectorId,
  ServiceConnectorStatus,
} from '@anchi/protocol';
import type { Guest } from './guest.ts';

/**
 * Setup of the trusted connector services (Gmail, Drive, Notion, Slack, X, Reddit), moved from the
 * desktop app. Credentials go to the guest over stdin; Google tokens are obtained in the guest from
 * an authorization code, so they never exist on the Mac.
 */

export const SERVICE_IDS: ServiceConnectorId[] = [
  'gmail',
  'drive',
  'notion',
  'slack',
  'x',
  'reddit',
];
export const GOOGLE_IDS: ServiceConnectorId[] = ['gmail', 'drive'];
const SERVICES = '/opt/secure-vm/services';
const LOGIN_TIMEOUT_MS = 590_000;
/** X requires an exactly registered callback URL, including the port. */
export const X_CALLBACK_PORT = 48173;
export const REDDIT_CALLBACK_PORT = 48174;
/** A named Google account within Gmail or Drive; `default` is the one used when none is named. */
export const ACCOUNT = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const DEFAULT_ACCOUNT = 'default';

/** Checks an account name for a Google service; Notion, Slack, X and Reddit take none. */
export function accountArg(id: ServiceConnectorId, account: string | undefined): string[] {
  if (account === undefined) return [];
  if (!GOOGLE_IDS.includes(id)) throw new Error(`${id} has no named accounts`);
  if (!ACCOUNT.test(account)) {
    throw new Error('account names are 1–32 lowercase letters, digits, "-" or "_"');
  }
  return [account];
}

type Exec = Guest['transport']['exec'];

async function json(exec: Exec, args: string[], stdin = ''): Promise<Record<string, unknown>> {
  const r = await exec(['/usr/bin/python3', ...args], stdin);
  let value: Record<string, unknown>;
  // Some admin tools print indented JSON, others one line after other output.
  const out = r.stdout.trim();
  try {
    value = JSON.parse(out) as Record<string, unknown>;
  } catch {
    try {
      value = JSON.parse(out.split('\n').at(-1) ?? '') as Record<string, unknown>;
    } catch {
      throw new Error('the guest did not answer; is it running?');
    }
  }
  if (r.code !== 0 || 'error' in value)
    throw new Error(String(value.error ?? 'SERVICE_ADMIN_FAILED'));
  return value;
}

/** Opens the sign-in page in the default browser; `anchi setup service` also prints the URL. */
export function openInBrowser(url: string): void {
  const cmd =
    process.platform === 'darwin' ? 'open' : process.platform === 'linux' ? 'xdg-open' : undefined;
  if (!cmd) return;
  // A missing command must not take the daemon down.
  const child = spawn(cmd, [url], { stdio: 'ignore', detached: true });
  child.on('error', () => {});
  child.unref();
}

export class ServiceSetup {
  /** Sign-ins in progress, by `<service>:<account>`; `supersede` settles a replaced attempt silently. */
  private logins = new Map<string, { server: Server; supersede: () => void }>();

  constructor(
    private guest: Guest,
    private onLogin: (r: {
      id: ServiceConnectorId;
      account?: string;
      ok: boolean;
      error?: string;
    }) => void = () => {},
    private openUrl: (url: string) => void = openInBrowser,
    /** The services this placement has. */
    private readonly ids: readonly ServiceConnectorId[] = SERVICE_IDS,
  ) {}

  private get exec(): Exec {
    return (args, stdin, timeout) => this.guest.transport.exec(args, stdin, timeout);
  }

  async status(): Promise<{
    services: ServiceConnectorStatus[];
    googleClient: boolean;
    googleClientSource: GoogleClientSource;
    xClient: boolean;
    redditClient: boolean;
  }> {
    const all = await json(this.exec, [`${SERVICES}/admin.py`, 'status']);
    const rules = ((await json(this.exec, [`${SERVICES}/policy_admin.py`, 'rules'])).rules ??
      {}) as Record<string, string>;
    const services = this.ids.map((id) => {
      const s = (all[id] ?? {}) as Record<string, unknown>;
      const accounts = (Array.isArray(s.accounts) ? s.accounts : []).map(
        (a: Record<string, unknown>): ServiceAccountStatus => ({
          name: String(a.name),
          connected: a.connected === true,
          account: typeof a.account === 'string' ? a.account : null,
          reauthRequired: a.reauth_required === true,
          revocationPending: a.revocation_pending === true,
        }),
      );
      return {
        id,
        connected: s.connected === true,
        account: typeof s.account === 'string' ? s.account : null,
        reauthRequired: s.reauth_required === true,
        revocationPending: s.revocation_pending === true,
        // Policy reports each service's mode; X and Reddit ask without a rule.
        mode:
          (rules[id] ?? (id === 'x' || id === 'reddit' ? 'ask' : 'auto')) === 'ask'
            ? ('ask' as const)
            : ('auto' as const),
        accounts,
      };
    });
    const source = all.client_source;
    return {
      services,
      googleClient: all.client_configured === true,
      googleClientSource: source === 'user' || source === 'builtin' ? source : null,
      xClient: (all.x as Record<string, unknown> | undefined)?.client_configured === true,
      redditClient: (all.reddit as Record<string, unknown> | undefined)?.client_configured === true,
    };
  }

  /** Notion or Slack token, then the account label from the service itself. */
  async setToken(id: ServiceConnectorId, token: string): Promise<void> {
    if (id === 'x' || id === 'reddit') throw new Error(`${id} connects through browser sign-in`);
    if (id !== 'notion' && id !== 'slack') throw new Error(`${id} connects through Google sign-in`);
    await json(this.exec, [`${SERVICES}/admin.py`, 'import-token', id], JSON.stringify({ token }));
    await this.probe(id);
  }

  private async probe(id: ServiceConnectorId, account?: string) {
    try {
      await json(this.exec, [
        `${SERVICES}/connector_admin.py`,
        id,
        'probe',
        ...accountArg(id, account),
      ]);
    } catch {
      // The label is a convenience; the connection itself is stored.
    }
  }

  /** Gmail and Drive: one account (`default` when omitted). */
  async disconnect(id: ServiceConnectorId, account?: string): Promise<void> {
    this.logins.get(`${id}:${account ?? DEFAULT_ACCOUNT}`)?.supersede();
    await json(this.exec, [
      `${SERVICES}/connector_admin.py`,
      id,
      'disconnect',
      ...accountArg(id, account),
    ]);
  }

  /**
   * `auto`: standing authorization. `ask`: every write waits for approval in the TUI. For X and
   * Reddit, `auto` lets agents publish under the user's account without approval.
   */
  async setMode(id: ServiceConnectorId, mode: 'auto' | 'ask'): Promise<void> {
    await json(this.exec, [`${SERVICES}/policy_admin.py`, 'mode', id, mode]);
  }

  /** The Google Cloud "Desktop app" OAuth client JSON, stored in the vault. */
  async setGoogleClient(clientJson: string): Promise<void> {
    if (clientJson.length > 16_384) throw new Error('client JSON too large');
    JSON.parse(clientJson);
    await json(this.exec, [`${SERVICES}/admin.py`, 'import-client', 'gmail'], clientJson);
  }

  /** Drops the imported client; the built-in one applies again when Anchi ships one. */
  async removeGoogleClient(): Promise<void> {
    await json(this.exec, [`${SERVICES}/admin.py`, 'remove-client']);
  }

  async setXClient(clientId: string): Promise<void> {
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(clientId)) throw new Error('BAD_X_CLIENT_ID');
    await json(
      this.exec,
      [`${SERVICES}/admin.py`, 'import-client', 'x'],
      JSON.stringify({ client_id: clientId }),
    );
  }

  async setRedditClient(clientId: string, developerUsername: string): Promise<void> {
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(clientId)) throw new Error('BAD_REDDIT_CLIENT_ID');
    if (!/^[A-Za-z0-9_-]{3,20}$/.test(developerUsername))
      throw new Error('BAD_REDDIT_DEVELOPER_USERNAME');
    await json(
      this.exec,
      [`${SERVICES}/admin.py`, 'import-client', 'reddit'],
      JSON.stringify({ client_id: clientId, developer_username: developerUsername }),
    );
  }

  async redditLogin(): Promise<string> {
    return this.oauthLogin('reddit', undefined, REDDIT_CALLBACK_PORT);
  }

  async xLogin(): Promise<string> {
    return this.oauthLogin('x', undefined, X_CALLBACK_PORT);
  }

  /**
   * Starts Google sign-in for Gmail or Drive: a loopback callback on 127.0.0.1, the
   * authorization URL from the guest, and the code back to the guest. Returns the URL to open.
   * `account` names one of several Google accounts (`default` when omitted).
   */
  async googleLogin(id: ServiceConnectorId, account?: string): Promise<string> {
    if (!GOOGLE_IDS.includes(id)) throw new Error(`${id} does not use Google sign-in`);
    return this.oauthLogin(id, account, 0);
  }

  private async oauthLogin(
    id: ServiceConnectorId,
    account: string | undefined,
    port: number,
  ): Promise<string> {
    const named = accountArg(id, account);
    const key = `${id}:${account ?? DEFAULT_ACCOUNT}`;
    this.logins.get(key)?.supersede();
    let expected = { host: '', state: '' };
    let finish: (r: { code: string; state: string } | 'superseded' | null) => void = () => {};
    const result = new Promise<{ code: string; state: string } | 'superseded' | null>(
      (r) => (finish = r),
    );
    const server = createServer((req, res) => {
      let url: URL;
      try {
        url = new URL(req.url ?? '/', 'http://127.0.0.1');
      } catch {
        res.writeHead(400).end();
        return;
      }
      const state = url.searchParams.get('state') ?? '';
      const valid =
        req.method === 'GET' &&
        url.pathname === '/callback' &&
        req.headers.host === expected.host &&
        expected.state.length > 0 &&
        Buffer.byteLength(state) === Buffer.byteLength(expected.state) &&
        url.searchParams.getAll('state').length === 1 &&
        url.searchParams.getAll('code').length <= 1 &&
        timingSafeEqual(Buffer.from(state), Buffer.from(expected.state));
      if (!valid) {
        res.writeHead(400).end();
        return;
      }
      const code = url.searchParams.get('code');
      res
        .writeHead(200, {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
        })
        .end('Authorization received. You can close this tab and return to Anchi.');
      finish(
        code && code.length <= 4096 && !url.searchParams.has('error') ? { code, state } : null,
      );
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', () => reject(new Error('OAUTH_CALLBACK_PORT_UNAVAILABLE')));
      server.listen(port, '127.0.0.1', resolve);
    });
    this.logins.set(key, {
      server,
      supersede: () => {
        server.close();
        finish('superseded');
      },
    });
    expected.host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    const flow = await json(
      this.exec,
      [`${SERVICES}/admin.py`, 'begin', id, ...named],
      JSON.stringify({ redirect_uri: `http://${expected.host}/callback` }),
    ).catch((err: Error) => {
      server.close();
      if (this.logins.get(key)?.server === server) this.logins.delete(key);
      throw err;
    });
    expected = { ...expected, state: String(flow.state) };
    const timer = setTimeout(() => finish(null), LOGIN_TIMEOUT_MS);
    void result.then(async (callback) => {
      clearTimeout(timer);
      server.close();
      if (this.logins.get(key)?.server === server) this.logins.delete(key);
      // A replaced attempt says nothing; the newer attempt reports for this account.
      if (callback === 'superseded') return;
      const who = account === undefined ? { id } : { id, account };
      if (!callback)
        return this.onLogin({ ...who, ok: false, error: 'sign-in cancelled or timed out' });
      try {
        await json(
          this.exec,
          [`${SERVICES}/admin.py`, 'complete', id, ...named],
          JSON.stringify(callback),
        );
        if (GOOGLE_IDS.includes(id)) await this.probe(id, account);
        this.onLogin({ ...who, ok: true });
      } catch (err) {
        this.onLogin({ ...who, ok: false, error: (err as Error).message });
      }
    });
    const url = String(flow.url);
    this.openUrl(url);
    return url;
  }

  stop(): void {
    for (const { supersede } of this.logins.values()) supersede();
  }
}
