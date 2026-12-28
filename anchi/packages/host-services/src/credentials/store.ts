import { randomBytes } from 'node:crypto';
import { ControlError, type SandboxRuntime, type ServiceConnector } from '../control/protocol.ts';
import type { Vault } from '../vault/store.ts';
import { VaultError } from '../vault/envelope.ts';

/**
 * The connector credentials a host placement keeps: static tokens the user pastes (validated
 * by shape only), and one AWS principal. Files, fields and status shapes follow
 * services/auth.py so the daemon reads both the same way.
 */

export const TOKENS: Record<string, { file: string; pattern: RegExp }> = {
  github: { file: 'github.json', pattern: /^(ghp_|gho_|ghu_|github_pat_)[A-Za-z0-9_]{20,255}$/ },
  linear: { file: 'linear.json', pattern: /^lin_api_[A-Za-z0-9]{20,100}$/ },
  posthog: { file: 'posthog.json', pattern: /^phx_[A-Za-z0-9]{20,100}$/ },
  // A user auth token, or a legacy one without prefix; organization tokens cannot read the API.
  sentry: { file: 'sentry.json', pattern: /^(sntryu_)?[a-f0-9]{64}$/ },
  firecrawl: { file: 'firecrawl.json', pattern: /^fc-[A-Za-z0-9]{20,100}$/ },
  figma: { file: 'figma.json', pattern: /^figd_[A-Za-z0-9_-]{20,200}$/ },
  // A bot token: user id, timestamp and signature, base64url, separated by dots.
  discord: {
    file: 'discord.json',
    pattern: /^[A-Za-z0-9_-]{18,40}\.[A-Za-z0-9_-]{4,10}\.[A-Za-z0-9_-]{20,80}$/,
  },
};
/** Tokens the services process uses itself; the egress proxy never injects them. */
const SERVICE_TOKENS: Record<ServiceConnector, { file: string; pattern: RegExp }> = {
  slack: { file: 'slack.json', pattern: /^xoxb-[A-Za-z0-9-]{30,190}$/ },
};
const STATIC_TOKENS: Record<string, { file: string; pattern: RegExp }> = {
  ...TOKENS,
  ...SERVICE_TOKENS,
};
export const AWS_FILE = 'aws.json';
const AWS_KEY_ID = /^(AKIA|ASIA)[A-Z0-9]{12,124}$/;
const AWS_REGION = /^[a-z]{2}(-gov)?-[a-z]+-[0-9]$/;
/** Connectors whose credentials the egress proxy may read. */
export const EGRESS_CONNECTORS: Record<string, string> = {
  ...Object.fromEntries(Object.entries(TOKENS).map(([c, spec]) => [c, spec.file])),
  aws: AWS_FILE,
};
const CONNECTOR_FILES: Record<string, string> = {
  ...EGRESS_CONNECTORS,
  slack: SERVICE_TOKENS.slack.file,
};

/** A login shorter than this is not worth importing, or sending. */
const IMPORT_MARGIN_S = 120;
const SEND_MARGIN_S = 30;
const CLAUDE_KINDS = { oauth: 'sk-ant-oat01-', api_key: 'sk-ant-api03-' } as const;
const RUNTIME_FILES: Record<SandboxRuntime, string> = {
  claude: 'claude.json',
  codex: 'codex.json',
};

export interface RuntimeStatus {
  configured: boolean;
  kind: string | null;
  expires_at: number | null;
  /** Codex: the ChatGPT account, an identifier. */
  account_id?: string;
}

export interface ConnectorStatus {
  connected: boolean;
  reauth_required: boolean;
  account: string | null;
  scope_text: string;
  revocation_pending: boolean;
  auth: 'token' | 'aws';
}

export class CredentialStore {
  constructor(private vault: Vault) {}

  private label(
    file: string,
    fallback?: (value: Record<string, unknown>) => string | null,
  ): string | null {
    if (!this.vault.unlocked) return null;
    try {
      const value = this.vault.read(file);
      const account = value.account;
      if (typeof account === 'string') return account;
      return fallback?.(value) ?? null;
    } catch (err) {
      if (err instanceof VaultError) return null;
      throw err;
    }
  }

  connectorStatus(connector: string): ConnectorStatus {
    if (connector === 'aws') {
      const connected = this.vault.exists(AWS_FILE);
      return {
        connected,
        reauth_required: connected && this.awsExpired(),
        account: connected
          ? this.label(AWS_FILE, (v) => {
              const id = String(v.access_key_id ?? '');
              return `${id.slice(0, 4)}…${id.slice(-4)}`;
            })
          : null,
        scope_text: '',
        revocation_pending: false,
        auth: 'aws',
      };
    }
    const spec = STATIC_TOKENS[connector];
    if (!spec) throw new ControlError('UNKNOWN_CONNECTOR');
    const connected = this.vault.exists(spec.file);
    return {
      connected,
      reauth_required: false,
      account: connected ? this.label(spec.file) : null,
      scope_text: '',
      revocation_pending: false,
      auth: 'token',
    };
  }

  /** Every connector's status, no secrets: what `admin.py status` returns for these. */
  status(): Record<string, ConnectorStatus> {
    const out: Record<string, ConnectorStatus> = {};
    for (const connector of [...Object.keys(STATIC_TOKENS), 'aws'])
      out[connector] = this.connectorStatus(connector);
    return out;
  }

  importToken(connector: string, token: string): ConnectorStatus {
    const spec = STATIC_TOKENS[connector];
    if (!spec) throw new ControlError('UNKNOWN_CONNECTOR');
    if (!spec.pattern.test(token)) throw new ControlError('BAD_TOKEN_FORMAT');
    this.vault.write(spec.file, {
      token,
      generation: randomBytes(16).toString('hex'),
      imported_at: Date.now() / 1000,
    });
    return this.connectorStatus(connector);
  }

  /** A dedicated least-privilege principal's keys; the proxy re-signs requests with them. */
  importAws(value: {
    access_key_id: string;
    secret_access_key: string;
    session_token?: string;
    region: string;
    expires_at?: number;
  }): ConnectorStatus {
    const {
      access_key_id: keyId,
      secret_access_key: secret,
      session_token: session,
      region,
    } = value;
    if (!AWS_KEY_ID.test(keyId)) throw new ControlError('BAD_AWS_ACCESS_KEY_ID');
    if (!/^[A-Za-z0-9/+=]{20,128}$/.test(secret)) throw new ControlError('BAD_AWS_SECRET');
    if (session !== undefined && !/^[A-Za-z0-9/+=]{16,4096}$/.test(session))
      throw new ControlError('BAD_AWS_SESSION_TOKEN');
    if (keyId.startsWith('ASIA') !== (session !== undefined))
      throw new ControlError('AWS_SESSION_TOKEN_MISMATCH');
    if (!AWS_REGION.test(region)) throw new ControlError('BAD_AWS_REGION');
    const stored: Record<string, unknown> = {
      access_key_id: keyId,
      secret_access_key: secret,
      region,
      generation: randomBytes(16).toString('hex'),
      imported_at: Date.now() / 1000,
    };
    if (session !== undefined) stored.session_token = session;
    if (value.expires_at !== undefined) stored.expires_at = value.expires_at;
    this.vault.write(AWS_FILE, stored);
    return this.connectorStatus('aws');
  }

  remove(connector: string): ConnectorStatus {
    const file = CONNECTOR_FILES[connector];
    if (!file) throw new ControlError('UNKNOWN_CONNECTOR');
    this.vault.remove(file);
    return this.connectorStatus(connector);
  }

  setAccount(connector: string, label: string): ConnectorStatus {
    const file = CONNECTOR_FILES[connector];
    if (!file) throw new ControlError('UNKNOWN_CONNECTOR');
    if (!label || label.length > 200) throw new ControlError('BAD_ACCOUNT_LABEL');
    const value = this.vault.read(file);
    value.account = label;
    this.vault.write(file, value);
    return this.connectorStatus(connector);
  }

  // ── runtime logins, used by task sandboxes only ──────────

  /** The files and fields of services/claude_admin.py and codex_admin.py. */
  importClaude(token: string, expiresAt?: number): RuntimeStatus {
    const kind = (Object.keys(CLAUDE_KINDS) as (keyof typeof CLAUDE_KINDS)[]).find((k) =>
      token.startsWith(CLAUDE_KINDS[k]),
    );
    if (!kind || !/^[A-Za-z0-9_-]{40,500}$/.test(token) || token.includes('anchi-placeholder'))
      throw new ControlError('CLAUDE_TOKEN_REQUIRED');
    if (
      expiresAt !== undefined &&
      (kind !== 'oauth' || expiresAt <= Date.now() / 1000 + IMPORT_MARGIN_S)
    )
      throw new ControlError('CLAUDE_TOKEN_EXPIRED_RELOGIN_ON_HOST');
    this.vault.write(RUNTIME_FILES.claude, {
      token,
      kind,
      ...(expiresAt === undefined ? {} : { expires_at: expiresAt }),
      generation: randomBytes(16).toString('hex'),
      imported_at: Date.now() / 1000,
    });
    return this.runtimeStatus('claude');
  }

  importCodex(accessToken: string, accountId: string): RuntimeStatus {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(accountId) || !/^[A-Za-z0-9_.-]{100,}$/.test(accessToken))
      throw new ControlError('CODEX_TOKEN_REQUIRED');
    let expiry: unknown;
    let account: unknown;
    try {
      const claims = JSON.parse(
        Buffer.from(accessToken.split('.')[1] ?? '', 'base64url').toString(),
      ) as Record<string, unknown>;
      expiry = claims.exp;
      account = (claims['https://api.openai.com/auth'] as Record<string, unknown> | undefined)
        ?.chatgpt_account_id;
    } catch {
      throw new ControlError('CODEX_TOKEN_REQUIRED');
    }
    if (account !== accountId || typeof expiry !== 'number')
      throw new ControlError('CODEX_TOKEN_REQUIRED');
    if (expiry <= Date.now() / 1000 + IMPORT_MARGIN_S)
      throw new ControlError('CODEX_TOKEN_EXPIRED_REIMPORT_ON_HOST');
    this.vault.write(RUNTIME_FILES.codex, {
      access_token: accessToken,
      account_id: accountId,
      expires_at: expiry,
      generation: randomBytes(16).toString('hex'),
    });
    return this.runtimeStatus('codex');
  }

  removeRuntime(runtime: SandboxRuntime): RuntimeStatus {
    this.vault.remove(RUNTIME_FILES[runtime]);
    return this.runtimeStatus(runtime);
  }

  runtimeStatus(runtime: SandboxRuntime): RuntimeStatus {
    const file = RUNTIME_FILES[runtime];
    if (!this.vault.exists(file)) return { configured: false, kind: null, expires_at: null };
    if (!this.vault.unlocked) return { configured: true, kind: null, expires_at: null };
    const value = this.vault.read(file);
    return {
      configured: true,
      kind: runtime === 'claude' ? String(value.kind) : 'chatgpt',
      expires_at: typeof value.expires_at === 'number' ? value.expires_at : null,
      ...(runtime === 'codex' ? { account_id: String(value.account_id) } : {}),
    };
  }

  /** What a sandbox may know to build its placeholders: identifiers, never an authenticator. */
  runtimeIdentifiers(runtime: SandboxRuntime): Record<string, string> {
    const value = this.runtimeCredential(runtime);
    return runtime === 'claude'
      ? { claude_kind: String(value.kind) }
      : { codex_account_id: String(value.account_id) };
  }

  /** Credential the proxy injects for a sandbox's own runtime; an expired login is not sent. */
  runtimeCredential(runtime: SandboxRuntime): { token: string } & Record<string, unknown> {
    const file = RUNTIME_FILES[runtime];
    if (!this.vault.unlocked) throw new ControlError('VAULT_LOCKED');
    if (!this.vault.exists(file))
      throw new ControlError(
        runtime === 'claude' ? 'CLAUDE_NOT_CONFIGURED' : 'CODEX_NOT_CONFIGURED',
      );
    const value = this.vault.read(file);
    if (
      typeof value.expires_at === 'number' &&
      value.expires_at <= Date.now() / 1000 + SEND_MARGIN_S
    )
      throw new ControlError(
        runtime === 'claude'
          ? 'CLAUDE_TOKEN_EXPIRED_RELOGIN_ON_HOST'
          : 'CODEX_TOKEN_EXPIRED_REIMPORT_ON_HOST',
      );
    return runtime === 'claude'
      ? { token: String(value.token), kind: value.kind }
      : { token: String(value.access_token), account_id: value.account_id };
  }

  /** Every secret value in the vault by label, for the scan; never leaves this process. */
  secrets(): Record<string, string> {
    if (!this.vault.unlocked) throw new ControlError('VAULT_LOCKED');
    const out: Record<string, string> = {};
    const fields = ['token', 'access_token', 'secret_access_key', 'session_token'];
    for (const [name, file] of Object.entries({ ...CONNECTOR_FILES, ...RUNTIME_FILES })) {
      if (!this.vault.exists(file)) continue;
      const value = this.vault.read(file);
      for (const field of fields)
        if (typeof value[field] === 'string') out[`${name} ${field}`] = value[field];
    }
    return out;
  }

  /** The token of a connector the services process works itself. */
  serviceToken(connector: ServiceConnector): string {
    const { file } = SERVICE_TOKENS[connector];
    if (!this.vault.unlocked) throw new ControlError('VAULT_LOCKED');
    if (!this.vault.exists(file)) throw new ControlError('NOT_CONNECTED');
    return String(this.vault.read(file).token);
  }

  awsRegion(): string | null {
    const { region } = this.vault.read(AWS_FILE);
    return typeof region === 'string' ? region : null;
  }

  private awsExpired(): boolean {
    if (!this.vault.unlocked) return false;
    const { expires_at: until } = this.vault.read(AWS_FILE);
    return typeof until === 'number' && until <= Date.now();
  }

  /** Credential the proxy injects for one connector; secrets only, no labels. */
  egressCredential(connector: string): Record<string, unknown> {
    const file = EGRESS_CONNECTORS[connector];
    if (!file) throw new ControlError('UNKNOWN_CONNECTOR');
    const value = this.vault.read(file);
    if (typeof value.expires_at === 'number' && value.expires_at <= Date.now())
      throw new ControlError('AWS_LOGIN_EXPIRED');
    const keys =
      connector === 'aws'
        ? ['access_key_id', 'secret_access_key', 'session_token', 'region']
        : ['token'];
    const out: Record<string, unknown> = {};
    for (const k of keys) if (k in value) out[k] = value[k];
    out.generation = value.generation;
    return out;
  }
}
