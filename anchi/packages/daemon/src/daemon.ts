import { PeerNetwork } from './peer-network.ts';
import { PeerTasks } from './peer-tasks.ts';
import { peerNodeSchema, peerRecordSchema } from '@anchi/protocol';
import { randomBytes } from 'node:crypto';
import { executionSchema } from '@anchi/protocol';
import { TeamCoordinator } from './team-coordinator.ts';
import { TeamWorker } from './team.ts';
import { listServers } from './remote.ts';
import type { DaemonClient } from './rpc.ts';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  watch,
  type FSWatcher,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createServer, type Server } from 'node:net';
import {
  agentFile,
  agentLayerSchema,
  HIGH_RISK_IDS,
  type HomeLayout,
  idSchema,
  listAgentIds,
  listImageIds,
  parseYamlAs,
  resolveAgent,
  type Runtime,
  runtimeSchema,
  HOST_SERVICE_CONNECTORS,
  listRoleIds,
} from '@anchi/core';
import {
  type AgentDeletion,
  type AgentDeletionPreview,
  type AgentSettings,
  type ConnectorSecret,
  type ConnectorStatus,
  type Inventory,
  type MethodName,
  type QuotaInfo,
  type Methods,
  type RoleUpdate,
  type SandboxSettingsInfo,
  SETUP_ACTIONS,
  type SetupAction,
  type ServiceConnectorId,
  type SetupStatus,
  type HostStatus,
  type TaskStatus,
  TOKEN_CONNECTOR_IDS,
  type TokenConnectorId,
} from '@anchi/protocol';
import { ApprovalWatcher } from './approvals.ts';
import { mergeAuditRows, summarizeAccess, summarizeAudit } from './audit.ts';
import { QuotaAlerts } from './quota.ts';
import {
  builderAgent,
  BUILDER_ID,
  chooseBuilderRuntime,
  parseBlocks,
  Proposals,
} from './builder.ts';
import { Guest, guestPlacement, InGuestTransport, type VmTransport, within } from './guest.ts';
import {
  disableHost,
  enableHost,
  hostFiles,
  hostPaths,
  HostServices,
  hostStatus,
  HostTransport,
  PROXY_CONNECTORS,
  readProfile,
} from './host-placement.ts';
import { hostRegistrar, SandboxCells } from './sandbox-cells.ts';
import { sandboxSettings, sandboxSettingsInfo, writeSandboxSettings } from './sandbox-settings.ts';
import {
  APP_VERSION,
  AWS_PROFILE,
  awsExport,
  awsLoginCommand,
  ghToken,
  hostConnectorsFile,
  hostOutput,
  HOST_SETUP_STEPS,
  IN_GUEST_SETUP_STEPS,
  installKind,
  readHostConnectors,
  SetupRunner,
  VAULT_KEY,
  writeHostConnectors,
  type HostConnectors,
} from './host.ts';
import { CELL_CEILING, DEFAULT_MAX_CELLS, Hub } from './hub.ts';
import { roleSettings, updateRoleFile } from './role-settings.ts';
import { agentSummary, type BuilderAgentInfo, builderInventoryText } from './inventory.ts';
import { tryConnect } from './launch.ts';
import { desktopNotify } from './notify.ts';
import { Peer } from './rpc.ts';
import {
  claudeStatus,
  hermesStatus,
  codexStatus,
  jwtExpiry,
  CONNECTOR_IDS,
  connectorStatuses,
  readHostCodexLogin,
  prepareEnvironment,
  setupStatus,
} from './setup.ts';
import { CodexSignIn, SIGN_IN_CANCELLED } from './codex-sign-in.ts';
import { ClaudeSignIn, SIGN_IN_CANCELLED as CLAUDE_SIGN_IN_CANCELLED } from './claude-sign-in.ts';
import { EVENTS_PAGE_LIMIT, Store } from './store.ts';
import { HostLogins, type ClaudeLogin } from './host-logins.ts';
import { ACCOUNT, SERVICE_IDS, ServiceSetup } from './services.ts';
import {
  allowEgressHost,
  delegatorsOf,
  parsePatch,
  removeDelegate,
  removeTemplateDelegate,
  agentSettingsView,
  settingsView,
  templateDelegatorsOf,
  updateAgentFile,
} from './settings.ts';
import { type SkillRemote, SkillStore } from './skills.ts';
import { TriggerRunner } from './triggers.ts';
import { type PullRequestCheck, WorkflowRuns } from './workflows.ts';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

function serviceId(v: unknown): ServiceConnectorId {
  if (!SERVICE_IDS.includes(v as ServiceConnectorId)) throw new Error('unknown service connector');
  return v as ServiceConnectorId;
}

/** A Google account name for Gmail or Drive; omitted means `default`. */
function optionalAccount(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || !ACCOUNT.test(v)) throw new Error('invalid account name');
  return v;
}

const STATUSES: TaskStatus[] = ['queued', 'running', 'done', 'failed', 'cancelled'];

const AWS_REFRESH_EVERY_MS = 60_000;
/** How long deleting a task waits for its sandbox to go. */
const DELETE_WAIT_MS = 20_000;
/** The AWS CLI renews a login's 15-minute credentials in their last 5 minutes, not before. */
const AWS_REFRESH_AHEAD_MS = 5 * 60_000;

export interface DaemonOptions {
  layout: HomeLayout;
  guest?: Guest;
  vm?: VmTransport;
  log?(msg: string): void;
  /** Skip desktop notifications (tests). */
  quiet?: boolean;
  /** How long a task waits for a free cell (tests). */
  roomWaitMs?: number;
  /** How often a workflow reads a pull request whose checks are pending (default a minute). */
  workflowPollMs?: number;
  idleMs?: number;
  turnTimeoutMs?: number;
  /** Host commands of setup steps and of connector imports (tests replace them). */
  setupSteps?: Partial<Record<SetupAction, string[][]>>;
  hostRun?: typeof hostOutput;
  /** Keep runtime access tokens in step with host logins (default true). */
  hostLoginSync?: boolean;
  /** Host credential readers; tests use temporary files and a fake Keychain. */
  hostLogins?: HostLogins;
  /** The ChatGPT sign-in without a terminal; tests give one with a fake Codex. */
  codexSignIn?: CodexSignIn;
  /** The Claude Code that signs in to Claude; the pinned download by default (tests: a fake). */
  claudeBinary?: () => Promise<string>;
  /** Where GitHub skills are fetched from; tests replace it. */
  skillRemote?: SkillRemote;
  /** Opens a URL for the user (Google sign-in); tests replace it. */
  openUrl?: (url: string) => void;
  /** Run schedule and polling triggers (default true). */
  triggers?: boolean;
  /** Watch the egress proxy's approval queue (default true). */
  approvals?: boolean;
  /** Start the host placement's services process (default true; tests never start it). */
  hostServices?: boolean;
  /** Shows a desktop notification; tests replace it. */
  notify?: (title: string, message: string) => Promise<void>;
  /** Reap guest cells at start (default true). */
  reap?: boolean;
  /** The vault key a remote server unlocks its vault with at start; tests point it elsewhere. */
  vaultKeyFile?: string;
  /** Tests connect real daemon sockets in place of SSH, with the same RPC boundary. */
  teamConnect?: (target: string) => Promise<DaemonClient>;
  teamPollMs?: number;
  peerPollMs?: number;
}

type Handlers = {
  [M in MethodName]: (
    params: Methods[M][0],
    clientId: string,
  ) => Promise<Methods[M][1]> | Methods[M][1];
};

const TASK_ID = /^t-[0-9a-f]{10}$/;

function str(v: unknown, what: string, max: number): string {
  if (typeof v !== 'string' || !v.length || v.length > max) throw new Error(`invalid ${what}`);
  return v;
}

function taskId(v: unknown): string {
  if (typeof v !== 'string' || !TASK_ID.test(v)) throw new Error('invalid task id');
  return v;
}

function connectorSecret(p: unknown): ConnectorSecret {
  const v = (p ?? {}) as Record<string, unknown>;
  if (TOKEN_CONNECTOR_IDS.includes(v.id as TokenConnectorId))
    return { id: v.id as TokenConnectorId, token: str(v.token, 'token', 1000) };
  if (v.id === 'aws') {
    return {
      id: 'aws',
      accessKeyId: str(v.accessKeyId, 'access key id', 200),
      secretAccessKey: str(v.secretAccessKey, 'secret access key', 200),
      sessionToken: v.sessionToken ? str(v.sessionToken, 'session token', 4096) : undefined,
      region: str(v.region, 'region', 40),
    };
  }
  throw new Error('unknown connector');
}

export class Daemon {
  readonly store: Store;
  readonly hub: Hub;
  readonly workflows: WorkflowRuns;
  readonly guest: Guest;
  readonly vm: VmTransport;
  readonly proposals: Proposals;
  readonly approvals: ApprovalWatcher;
  readonly team: TeamCoordinator;
  readonly worker: TeamWorker;
  readonly peers: PeerNetwork;
  readonly peerTasks: PeerTasks;
  private quotaAlerts: QuotaAlerts;
  readonly triggers: TriggerRunner;
  readonly skills: SkillStore;
  /** The last inventory, so proposals can be checked without asking the guest again. */
  private lastInventory: Inventory | undefined;
  readonly services: ServiceSetup;
  private server?: Server;
  private watchers: FSWatcher[] = [];
  private clients = new Map<string, Peer>();
  private readonly install = installKind();
  private startedAt = Date.now();
  private log: (msg: string) => void;
  private setup: SetupRunner;
  private preparing: Runtime | undefined;
  private hostRun: typeof hostOutput;
  private awsTimer?: NodeJS.Timeout;
  private sweepTimer?: NodeJS.Timeout;
  private purgeTimer?: NodeJS.Timeout;
  private hostLoginTimer?: NodeJS.Timeout;
  private hostLoginDebounce?: NodeJS.Timeout;
  private stopping = false;
  private hostLogins: HostLogins;
  private codexSignIn: CodexSignIn;
  private claudeSignIn: ClaudeSignIn;
  private hostLoginSync?: Promise<void>;
  private codexImporting = false;
  /** The proxy and the auth service of a host placement, as this daemon's children. */
  private hostServices?: HostServices;

  /**
   * Keeps the vault's Codex access token current (phase 3, F4: on by default, off with
   * `codexAutoImport: false`). When the Mac's Codex CLI has refreshed its login, the newer
   * access token and the account id are imported, as `setup codex` does; the refresh token
   * stays on the Mac.
   */
  async syncCodex(file = this.hostLogins.codexFile, signedIn = false): Promise<boolean> {
    // `codexAutoImport` is about the user's own Codex CLI; a sign-in in Anchi is always kept.
    if ((!signedIn && this.settings().codexAutoImport === false) || this.codexImporting) {
      return false;
    }
    let login: { accessToken: string; accountId: string };
    try {
      login = readHostCodexLogin(file);
    } catch {
      return false; // not logged in on this Mac
    }
    const hostExpiry = jwtExpiry(login.accessToken);
    if (!hostExpiry || hostExpiry <= Date.now() + 60_000) return false;
    this.codexImporting = true;
    try {
      const vault = await codexStatus(this.guest).catch(() => null);
      if (
        !vault ||
        (vault.connected &&
          (vault.accountId !== login.accountId || (vault.expiresAt ?? 0) >= hostExpiry))
      )
        return false;
      await this.guest.importCodex(login.accessToken, login.accountId);
      this.log(`codex token imported; valid until ${new Date(hostExpiry).toISOString()}`);
      void this.refreshSetup();
      return true;
    } catch {
      this.log('codex token import failed; retry from Runtimes');
      return false;
    } finally {
      this.codexImporting = false;
    }
  }

  /** Discovery is read-only until the existing VM and vault are ready. Never replaces a manual Claude token. */
  async syncHostLogins(): Promise<void> {
    if (this.stopping) return;
    if (this.hostLoginSync) return this.hostLoginSync;
    this.hostLoginSync = this.importHostLogins();
    try {
      await this.hostLoginSync;
    } finally {
      this.hostLoginSync = undefined;
    }
  }

  private async importHostLogins(): Promise<void> {
    const settings = this.settings();
    const found = await this.hostLogins.read({
      codex: settings.codexAutoImport !== false,
      claude: settings.claudeAutoImport !== false,
    });
    const status = await setupStatus(this.guest, this.vm, this.services).catch(() => null);
    if (
      !status ||
      status.vm !== 'running' ||
      !status.installed ||
      !status.vaultUnlocked ||
      status.error ||
      status.guestOutdated
    )
      return;
    // A sign-in in Anchi takes the place of the user's own Codex login.
    if (this.codexSignIn.signedIn()) await this.syncSignedInCodex();
    else if (found.codex) await this.syncCodex();
    if (found.claude) await this.syncClaude(found.claude);
  }

  /** Refreshes Anchi's own ChatGPT sign-in when it is due, then imports its access token. */
  private async syncSignedInCodex(): Promise<void> {
    let expiry: number | null = null;
    try {
      expiry = jwtExpiry(readHostCodexLogin(this.codexSignIn.authFile).accessToken);
    } catch {
      // Expired or unreadable: refreshing is the way back.
    }
    await this.codexSignIn
      .refreshIfDue(expiry)
      .catch((err: Error) => this.log(`codex sign-in refresh failed: ${err.message}`));
    await this.syncCodex(this.codexSignIn.authFile, true);
  }

  /** Imports a sign-in that just finished; false when the vault cannot take it yet. */
  private async importSignedInCodex(): Promise<boolean> {
    try {
      const login = readHostCodexLogin(this.codexSignIn.authFile);
      await this.guest.importCodex(login.accessToken, login.accountId);
      this.log('codex sign-in imported');
      void this.refreshSetup();
      return true;
    } catch {
      // The VM or vault is not ready: syncHostLogins imports it once it is.
      return false;
    }
  }

  private async syncClaude(login: ClaudeLogin): Promise<void> {
    try {
      const vault = await this.guest.claudeStatus();
      // A null expiry is a manually supplied setup-token or API key, including older installs.
      if (
        vault.configured &&
        (vault.expires_at == null || vault.expires_at * 1000 >= login.expiresAt)
      )
        return;
      await this.guest.importClaude(login.token, login.expiresAt);
      this.log('claude host login imported');
    } catch {
      this.log('claude host login import failed; retry from Runtimes');
    }
  }

  private async readSetupStatus(): Promise<SetupStatus> {
    await this.hostLoginSync;
    const status = await setupStatus(this.guest, this.vm, this.services);
    const loginEnded = this.awsLoginEnded();
    return {
      ...status,
      connectors: status.connectors.map((c) =>
        c.id === 'aws' && loginEnded ? { ...c, loginEnded } : c,
      ),
      hostLogins: this.hostLogins.status,
    };
  }

  private settings(): Record<string, unknown> {
    try {
      const value = parseYaml(
        readFileSync(join(this.opts.layout.root, 'settings.yaml'), 'utf8'),
      ) as unknown;
      return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }

  /**
   * A desktop notification (macOS; Linux with notify-send), unless `quiet` (tests) or
   * `desktopNotifications: false` in ~/.anchi/settings.yaml.
   */
  private notify(title: string, message: string): void {
    if (this.opts.quiet || this.settings().desktopNotifications === false) return;
    void (this.opts.notify ?? desktopNotify)(title, message);
  }

  /**
   * How long the egress proxy holds a write for the user's approval, in seconds:
   * `approvalTimeoutMinutes` in ~/.anchi/settings.yaml (1 to 720), else the proxy's default
   * (5 minutes). Writes held by the connector services keep the policy service's ten minutes.
   */
  approvalTimeoutS(): number | undefined {
    const raw = this.settings().approvalTimeoutMinutes;
    if (raw === undefined || raw === null) return undefined;
    const minutes = Number(raw);
    if (Number.isInteger(minutes) && minutes >= 1 && minutes <= 720) return minutes * 60;
    this.warnOnce(
      `settings.yaml: approvalTimeoutMinutes ${String(raw)} is not a whole number from 1 to 720; using the default (5)`,
    );
    return undefined;
  }

  /** `highRisk.disable` of ~/.anchi/settings.yaml: exempt for every agent. */
  private globalHighRisk(): string[] {
    const highRisk = this.settings().highRisk as { disable?: unknown } | undefined;
    return Array.isArray(highRisk?.disable) ? highRisk.disable.map(String) : [];
  }

  /**
   * Sends the user's settings the egress proxy applies to the egress proxy: high-risk
   * exceptions (`highRisk: {disable: [ids]}`) and the approval timeout.
   */
  async pushEgressSettings(): Promise<void> {
    const disabled = this.globalHighRisk();
    const timeout = this.approvalTimeoutS();
    try {
      const r = await this.guest.transport.exec(
        ['anchi-cell', 'egress-settings'],
        JSON.stringify({
          high_risk_disabled: disabled,
          ...(timeout === undefined ? {} : { approval_timeout_s: timeout }),
        }),
      );
      if (r.code !== 0) this.log(`egress settings not applied: ${r.stdout.trim().slice(0, 200)}`);
    } catch (err) {
      this.log(`egress settings not applied: ${(err as Error).message}`);
    }
  }

  /**
   * Cells working at once: `maxCells` in ~/.anchi/settings.yaml (1–16), default 4. Each working
   * cell can use up to 2 GB of the guest's memory. A number outside
   * the range becomes the nearest one allowed, and anything else the default; both are logged,
   * so a typo does not silently halve the cells the user asked for.
   */
  maxCells(): number {
    const raw = this.settings().maxCells;
    if (raw === undefined || raw === null) return DEFAULT_MAX_CELLS;
    const n = Number(raw);
    if (!Number.isFinite(n)) {
      this.warnOnce(`settings.yaml: maxCells is not a number; using ${DEFAULT_MAX_CELLS}`);
      return DEFAULT_MAX_CELLS;
    }
    const value = Math.min(Math.max(Math.round(n), 1), CELL_CEILING);
    if (value !== n) {
      this.warnOnce(`settings.yaml: maxCells ${n} is outside 1–${CELL_CEILING}; using ${value}`);
    }
    return value;
  }

  /** The same settings warning every time a cell starts would fill the log. */
  private warned = '';
  private warnOnce(message: string) {
    if (this.warned === message) return;
    this.warned = message;
    this.log(message);
  }

  /** The builder's runtime when settings.yaml names none: the first connected one. */
  private autoBuilderRuntime: Runtime = 'codex';

  /**
   * The runtime the builder runs on: `builderRuntime` in ~/.anchi/settings.yaml, else the first
   * connected of codex, claude-code and hermes (`chooseBuilderRuntime`). Read when a builder
   * task starts; a task keeps the runtime its session started on.
   */
  builderRuntime(): Runtime {
    const raw = this.settings().builderRuntime;
    if (raw === undefined || raw === null) return this.autoBuilderRuntime;
    const parsed = runtimeSchema.safeParse(raw);
    if (parsed.success) return parsed.data;
    this.warnOnce(
      `settings.yaml: builderRuntime ${String(raw)} is not codex, claude-code or hermes; using ${this.autoBuilderRuntime}`,
    );
    return this.autoBuilderRuntime;
  }

  /** The guest's components come from another Anchi version; set by the latest setup status. */
  private guestOutdated?: { guest: string | null; app: string };
  private warnedGuest = false;

  /** What a fresh setup status changes: the builder's runtime and the outdated-guest warning. */
  private noteSetup(status: SetupStatus): void {
    if (status.vm === 'running') {
      const runtime = chooseBuilderRuntime(status);
      if (runtime !== this.autoBuilderRuntime) {
        this.autoBuilderRuntime = runtime;
        this.log(`builder runtime: ${runtime} (the first runtime connected)`);
        this.hub.reload();
      }
    }
    this.guestOutdated = status.guestOutdated
      ? { guest: status.guestVersion ?? null, app: status.appVersion ?? APP_VERSION }
      : undefined;
    if (this.guestOutdated && !this.warnedGuest) {
      this.warnedGuest = true;
      this.log(this.guestWarning());
    }
  }

  private guestWarning(): string {
    const { guest, app } = this.guestOutdated ?? { guest: null, app: APP_VERSION };
    return `⚠ the guest's components were installed by Anchi ${guest ?? 'an older release'}; this is Anchi ${app}: run anchi setup install (Runtimes → I) to update them`;
  }

  /**
   * Host placement: starts the services process (proxy, vault, approvals) once installed, then
   * registers the host principal. Failures are logged; `host.status` says what is missing.
   */
  private startHostServices(): Promise<void> {
    // One start at a time: a vault step that arrives while the daemon's own start is still
    // waiting for the control socket waits for that start instead of spawning a second process.
    this.hostStarting ??= this.startHostServicesOnce().finally(() => {
      this.hostStarting = undefined;
    });
    return this.hostStarting;
  }

  private hostStarting: Promise<void> | undefined;

  private async startHostServicesOnce(): Promise<void> {
    const services = this.hostServices;
    if (!services || this.opts.hostServices === false) return;
    if (!(this.vm as HostTransport).installed() || services.running()) return;
    try {
      await services.start();
      this.log('host placement: services started');
    } catch (err) {
      this.log(`host placement: ${(err as Error).message}`);
    }
  }

  /**
   * Before a vault step on the host placement, the services that hold the vault must be up:
   * right after `daemon start` they may still be starting (seen on a Linux CI runner).
   */
  private async beforeSetupStep(action: SetupAction): Promise<void> {
    if (this.vm.placement === 'host' && action.startsWith('vault-')) await this.startHostServices();
  }

  /** The connectors with a credential in the vault, as the host principal's grants. */
  private async grantedConnectors(): Promise<string[]> {
    const all: Record<string, { connected: boolean } | undefined> = await this.guest
      .connectorStatus()
      .catch(() => ({}));
    return PROXY_CONNECTORS.filter((id) => Boolean(all[id]?.connected));
  }

  /** Registers (again) the host principal with its connectors; nothing without the proxy. */
  private async registerHost(): Promise<void> {
    if (!this.hostServices?.running()) return;
    try {
      await this.hostServices.register(
        await this.grantedConnectors(),
        readProfile((this.vm as HostTransport).paths),
      );
    } catch (err) {
      this.log(`host placement: ${(err as Error).message}`);
    }
  }

  /** On this computer tasks run only in sandboxes, once the user has turned them on. */
  private runsTasks(): boolean {
    return !(this.vm instanceof HostTransport) || this.vm.sandboxes !== undefined;
  }

  /** A host placement without sandboxes runs no cells: tasks need a remote server. */
  private noCells(): void {
    if (!this.runsTasks())
      throw new Error(
        'HOST_PLACEMENT: this daemon runs no agent cells; use your own claude or codex session (anchi host status), or set `sandboxes` in settings.yaml (docs/HOST_PLACEMENT.md)',
      );
  }

  private taskSandboxes(vm: HostTransport): SandboxCells | undefined {
    try {
      const settings = sandboxSettings(this.settings().sandboxes);
      if (!settings) return undefined;
      return new SandboxCells({
        paths: vm.paths,
        settings,
        isRole: (id) => this.hub.isRole(id),
        registrar: hostRegistrar(vm.client),
        log: this.log,
        exists: (task) => this.store.getTask(task) !== undefined,
        keeps: (task) => this.hub.keepsFiles(task),
        place: (task) => this.hub.placeOf(task),
        changed: () => {
          if (!this.stopping) this.hub.emitAgents();
        },
        notice: (task, text) => {
          if (!this.stopping) this.hub.notice(task, text);
        },
      });
    } catch (err) {
      this.log(`task sandboxes are off: ${(err as Error).message}`);
      return undefined;
    }
  }

  /**
   * Takes up a changed `sandboxes` setting. Turned on, it does what a start would have done;
   * turned off, it holds from the next start, as tasks may be in sandboxes now.
   */
  private async applySandboxes(): Promise<void> {
    if (!(this.vm instanceof HostTransport)) return;
    if (!this.vm.sandboxes) {
      this.vm.sandboxes = this.taskSandboxes(this.vm);
      if (!this.vm.sandboxes) return;
      this.log('task sandboxes are on');
      await this.reapCells();
      if (this.stopping) return;
      if (this.opts.triggers !== false) this.triggers.start();
      if (this.opts.hostLoginSync !== false) void this.syncHostLogins();
      return;
    }
    try {
      const settings = sandboxSettings(this.settings().sandboxes);
      if (settings) this.vm.sandboxes.configure(settings);
    } catch (err) {
      this.log(`task sandboxes stay as they were: ${(err as Error).message}`);
    }
  }

  private sandboxInfo(): SandboxSettingsInfo {
    const roles = this.hub.roles().map((r) => r.id);
    try {
      return sandboxSettingsInfo(sandboxSettings(this.settings().sandboxes), roles);
    } catch {
      return sandboxSettingsInfo(undefined, roles);
    }
  }

  /** Saved homes go with their tasks. */
  private pruneHomes(): Promise<void> {
    if (!(this.vm instanceof HostTransport) || !this.vm.sandboxes) return Promise.resolve();
    return this.vm.sandboxes
      .prune()
      .catch((err: Error) => this.log(`cleaning up after deleted tasks failed: ${err.message}`));
  }

  /** Sandboxes of deleted tasks that are still there. */
  private sandboxesLeft(): { sandboxesLeft?: string[] } {
    const left = this.vm instanceof HostTransport ? this.vm.sandboxes?.left() : undefined;
    return left?.length ? { sandboxesLeft: left } : {};
  }

  private hostOnly(): HostTransport {
    if (!(this.vm instanceof HostTransport))
      throw new Error(
        'HOST_PLACEMENT_ONLY: this daemon runs on a remote server; see docs/HOST_PLACEMENT.md',
      );
    return this.vm;
  }

  private async hostStatusNow(): Promise<HostStatus> {
    const vm = this.hostOnly();
    return hostStatus(
      vm.paths,
      hostFiles(),
      await this.grantedConnectors(),
      this.hostServices?.running() ?? false,
    );
  }

  /**
   * A restart (a reboot, a disk resize, the services process ending) clears the vault's master
   * key from memory, and triggers and tasks then fail until someone unlocks it. The vault key
   * lies on the same machine as the encrypted vault, so staying locked protects nothing here:
   * unlock it at start.
   */
  private async unlockServerVault(): Promise<void> {
    if (!existsSync(this.opts.vaultKeyFile ?? VAULT_KEY)) return;
    try {
      if (!(await this.guest.servicesInstalled())) return;
      if ((await this.guest.vaultStatus()).unlocked) return;
      await this.setup.run('vault-unlock', () => {});
      this.log('unlocked the vault with the vault key on this server');
      // The import at start found the vault locked; without this it waits for the timer.
      if (this.opts.hostLoginSync === false) return;
      await this.hostLoginSync;
      await this.syncHostLogins();
    } catch (err) {
      this.log(`the vault stays locked: ${(err as Error).message}`);
    }
  }

  private async refreshSetup(): Promise<void> {
    const status = await setupStatus(this.guest, this.vm, this.services).catch(() => undefined);
    if (status) this.noteSetup(status);
  }

  /** Days finished tasks are kept: `retentionDays` in ~/.anchi/settings.yaml, default 90. */
  retentionDays(): number {
    const file = join(this.opts.layout.root, 'settings.yaml');
    try {
      const value = parseYaml(readFileSync(file, 'utf8')) as { retentionDays?: unknown } | null;
      const days = Number(value?.retentionDays);
      if (Number.isInteger(days) && days >= 1 && days <= 3650) return days;
    } catch {
      // No settings file: the default.
    }
    return 90;
  }
  private awsRefreshFailing = false;
  private awsRefresh?: Promise<void>;
  /** Tasks told once that AWS needs a login. */
  private awsNoted = new Set<string>();

  constructor(private opts: DaemonOptions) {
    this.hostLogins = opts.hostLogins ?? new HostLogins();
    this.codexSignIn =
      opts.codexSignIn ??
      new CodexSignIn({ home: opts.layout.root, log: (line) => this.log(line) });
    this.log = opts.log ?? ((m) => console.log(`${new Date().toISOString()} ${m}`));
    this.vm =
      opts.vm ??
      (guestPlacement() === 'host'
        ? new HostTransport(hostPaths(opts.layout))
        : new InGuestTransport());
    this.claudeSignIn = new ClaudeSignIn({
      home: opts.layout.root,
      log: (line) => this.log(line),
      // A host-placement daemon shares the user's computer; a daemon in the guest is a remote server.
      browserHere: this.vm.placement === 'host',
      store: async (token) => {
        await this.guest.importClaude(token);
        this.log('claude sign-in imported');
        void this.refreshSetup();
      },
      binary: opts.claudeBinary,
    });
    this.guest = opts.guest ?? new Guest(this.vm);
    this.store = new Store(opts.layout.dbFile);
    this.skills = new SkillStore(join(opts.layout.root, 'skills'), opts.skillRemote);
    this.proposals = new Proposals(opts.layout, () => ({ inventory: this.quickInventory() }));
    const inGuest = this.vm.placement === 'local';
    const onHost = this.vm.placement === 'host';
    if (this.vm instanceof HostTransport) {
      this.vm.sandboxes ??= this.taskSandboxes(this.vm);
      // Each time the services (re)start, the principal and the settings go to them again.
      this.hostServices = new HostServices(this.vm, this.log, undefined, () => {
        void this.registerHost().then(() => this.pushEgressSettings());
      });
    }
    // Inside a remote server the browser is the client's: it opens the URL the call returns.
    this.services = new ServiceSetup(
      this.guest,
      (r) => this.broadcast('oauth', r),
      opts.openUrl ?? (inGuest ? () => {} : undefined),
      onHost ? HOST_SERVICE_CONNECTORS : undefined,
    );
    this.setup = new SetupRunner(
      opts.setupSteps ?? (onHost ? HOST_SETUP_STEPS : IN_GUEST_SETUP_STEPS),
    );
    this.approvals = new ApprovalWatcher(this.guest.transport, this.log, (id) =>
      this.hub.origin(id),
    );
    this.approvals.on('changed', () => {
      if (!this.stopping) this.broadcast('approvals', { approvals: this.allApprovals() });
    });
    this.approvals.on('added', (a) => {
      this.hub.notice(
        a.task,
        `⏸ waiting for your approval: ${a.operation} (${a.reason || a.connector})`,
      );
      // Also while the TUI is open: the user may be in another window, and the write is
      // refused when nobody answers in time.
      this.notify(
        `Anchi: @${a.agent} asks for approval`,
        `${a.connector}: ${a.operation}${a.reason ? ` · ${a.reason}` : ''} · ${Math.max(1, Math.round(a.timeout / 60))} min to decide`,
      );
    });
    this.approvals.on('credential', (c) => {
      const task = this.store.getTask(c.task);
      if (!task) return;
      this.hub.notice(
        task.id,
        `⚠ the cell sent a credential of its own (not an Anchi placeholder) to ${c.host}: ${c.method} ${c.path}`,
      );
      this.log(`${task.id} sent a credential of its own to ${c.host}`);
      this.notify(
        `Anchi: @${task.agentId} sent a credential of its own`,
        `${task.id}: to ${c.host}. Anchi's credentials never enter a cell; see the task's access (a).`,
      );
    });
    this.approvals.on('unavailable', ({ task, connector }) => {
      if (connector === 'aws') void this.awsUnavailable(task);
    });
    this.approvals.on('notice', ({ task, text }) => {
      if (this.store.getTask(task)) this.hub.notice(task, text);
    });
    this.approvals.on('resolved', ({ approval, decided }) => {
      if (!decided) this.hub.notice(approval.task, `⏹ approval for ${approval.operation} expired`);
    });
    this.hostRun = opts.hostRun ?? hostOutput;
    this.hub = new Hub({
      peers: () => this.peerTasks,
      team: () => this.team,
      worker: () => this.worker,
      layout: opts.layout,
      store: this.store,
      guest: this.guest,
      files: () => (this.vm instanceof HostTransport ? this.vm.sandboxes : undefined),
      idleMs: opts.idleMs,
      roomWaitMs: opts.roomWaitMs,
      maxCells: () => this.maxCells(),
      turnTimeoutMs: opts.turnTimeoutMs,
      skills: this.skills,
      // The builder starts each turn knowing what exists (skills, connectors, directories,
      // agents, with the files of those the message names).
      turnInput: async (agent, text) =>
        agent.id === BUILDER_ID
          ? `${builderInventoryText(await this.inventory(), this.builderAgents(), text, this.hub.roles())}\n\n${text}`
          : text,
      submitResult: (id, result) => this.workflows.submit(id, result),
      onPolicyApproval: (task, connector, id) =>
        this.approvals.addPolicy(this.guest, task, connector, id),
      log: this.log,
      // The builder runs on whichever runtime is connected (or the one settings.yaml names).
      builtins: [
        { id: BUILDER_ID, agent: (runtime) => builderAgent(runtime ?? this.builderRuntime()) },
      ],
    });
    this.workflows = new WorkflowRuns({
      layout: opts.layout,
      store: this.store,
      createTask: (agent, text, step) => this.hub.createTask(agent, text, 'workflow', step),
      sendTask: (id, text, step) => {
        this.store.setTaskStep(id, step);
        return this.hub.sendTask(id, text);
      },
      retryTask: (id) => this.hub.retryTask(id),
      cancelTask: (id) => this.hub.cancelTask(id),
      releaseTask: (id) => this.hub.releaseCell(id),
      wait: (id) => this.hub.wait(id),
      pullRequest: async (ref, paths) => {
        if (!(this.vm instanceof HostTransport)) throw new Error('HOST_PLACEMENT_ONLY');
        return (await this.vm.client.call(
          { op: 'github.pull', ref, protected: paths },
          180_000,
        )) as PullRequestCheck;
      },
      unavailable: (access) => (Object.hasOwn(access, 'aws') ? this.awsEnded() : null),
      changed: (run) => {
        this.broadcast('workflow', { run });
        if (run.status !== 'running' && run.status !== 'cancelled' && this.clients.size === 0)
          this.notify(`Workflow ${run.workflow}: ${run.status}`, run.reason ?? '');
      },
      log: this.log,
      pollMs: opts.workflowPollMs,
    });
    this.team = new TeamCoordinator({
      layout: opts.layout,
      store: this.store,
      tools: this.hub.tools,
      origin: (id) => this.hub.originChain(id),
      record: (task, event) => this.hub.record(task, event),
      changed: () => this.broadcast('approvals', { approvals: this.allApprovals() }),
      connect: opts.teamConnect,
      pollMs: opts.teamPollMs,
    });
    this.worker = new TeamWorker({
      layout: opts.layout,
      store: this.store,
      hub: this.hub,
      approvals: () => this.approvals.list(),
      decide: (id, allow) => this.approvals.decide(id, allow, this.guest),
    });
    this.peers = new PeerNetwork({
      layout: opts.layout,
      store: this.store,
      // A role is not an agent others can give work to.
      agents: () => this.hub.summaries().filter((a) => !a.role),
      handle: (node, method, params) => this.peerTasks.handle(node, method, params),
      intervalMs: opts.peerPollMs,
      changed: () => {
        if (!this.stopping && this.peerTasks)
          this.broadcast('agents', { agents: this.teamAgents() });
      },
    });
    this.peerTasks = new PeerTasks({
      layout: opts.layout,
      store: this.store,
      hub: this.hub,
      network: this.peers,
      approvals: () => this.approvals.list(),
      decide: (id, allow) => this.approvals.decide(id, allow, this.guest),
      changed: () => this.broadcast('approvals', { approvals: this.allApprovals() }),
      pollMs: opts.peerPollMs,
    });
    this.triggers = new TriggerRunner(
      {
        agents: () => this.hub.resolvedAgents(),
        start: (agentId, text, trigger) => this.hub.createTask(agentId, text, trigger),
      },
      this.store,
      this.guest,
      this.log,
    );
    this.hub.on('event', (e) => this.broadcast('event', e));
    this.hub.on('agents', () => {
      if (!this.stopping) this.broadcast('agents', { agents: this.teamAgents() });
    });
    this.hub.on('scanPartial', ({ taskId, agentId, files, reason }) => {
      this.log(`credential scan of ${taskId} stopped at its ${reason} limit after ${files} files`);
      this.notify(
        `Anchi: the credential scan of @${agentId}'s cell was cut short`,
        `${taskId}: ${files} files checked before the ${reason} limit; the rest was not scanned. See the task.`,
      );
    });
    this.hub.on('scanFinding', ({ taskId, agentId, labels }) => {
      this.log(`credential scan of ${taskId} found ${labels.join(', ')}`);
      this.notify(
        `Anchi: credential found in @${agentId}'s cell`,
        `${taskId}: ${labels.join(', ')}`,
      );
    });
    this.hub.on('task', (task) => {
      this.broadcast('tasks', { task });
      if (task.status === 'done' || task.status === 'failed') {
        this.log(`task ${task.id} (${task.agentId}) ${task.status}`);
        // Only without a client: the TUI shows the result itself.
        if (this.clients.size === 0)
          this.notify(`@${task.agentId} ${task.status}`, task.result ?? '');
      }
    });
    this.quotaAlerts = new QuotaAlerts(
      () => this.quota(),
      (title, message) => {
        this.log(`${title}: ${message}`);
        this.notify(title, message);
      },
    );
    this.hub.on('turnEnded', () => {
      void this.quotaAlerts.check().catch(() => {});
    });
    this.hub.on('turnEnded', ({ task, reply }) => {
      if (task.agentId !== BUILDER_ID) return;
      const proposal = this.proposals.add(parseBlocks(reply));
      if (proposal) this.broadcast('proposal', { proposal });
    });
  }

  /**
   * What agents can be given: installed skills, connectors (asked from the guest; null when it
   * cannot answer), agents and images.
   */
  /** The subscription limits the egress proxy last saw, by runtime. */
  private async quota(): Promise<QuotaInfo[]> {
    const runtimes: Record<string, string> = { codex: 'codex', anthropic: 'claude-code' };
    const seen = await this.guest.quota();
    const known = Object.keys(seen).map((rule) => runtimes[rule] ?? rule);
    // A connected runtime with no data still gets a row, so a missing one is visible.
    const status = await setupStatus(this.guest, this.vm, this.services).catch(() => undefined);
    const connected = status?.vm === 'running' && status.vaultUnlocked ? status : undefined;
    const pending: QuotaInfo[] = (['codex', 'claude-code'] as const)
      .filter((id) => (id === 'codex' ? connected?.codex.connected : connected?.claude.connected))
      .filter((id) => !known.includes(id))
      .map((id) => ({ runtime: id, ts: 0, status: 0, headers: {} }));
    const info: QuotaInfo[] = Object.entries(seen).map(([rule, q]) => ({
      runtime: runtimes[rule] ?? rule,
      ts: Math.round(q.ts * 1000),
      status: q.status,
      headers: q.headers ?? {},
      ...(q.windows
        ? {
            plan: q.plan ?? null,
            limited: q.limited === true,
            windows: q.windows.map((w) => ({
              name: w.name,
              usedPercent: w.used_percent,
              windowMinutes: w.window_minutes,
              resetAt: typeof w.reset_at === 'number' ? w.reset_at * 1000 : null,
            })),
          }
        : {}),
    }));
    return [...info, ...pending];
  }

  async inventory(): Promise<Inventory> {
    const status = await setupStatus(this.guest, this.vm, this.services).catch(() => undefined);
    const known = status?.vm === 'running' && status.vaultUnlocked;
    const inventory: Inventory = {
      servers: listServers(this.opts.layout.root)
        .filter((server) => server.name !== 'local')
        .map((server) => server.name),
      skills: this.skills.list().map(({ id, name, description }) => ({ id, name, description })),
      connectors: [
        ...(status?.connectors ?? []).map((c) => ({
          id: c.id,
          connected: known ? c.connected : null,
        })),
        ...SERVICE_IDS.map((id) => {
          const svc = status?.services?.find((x) => x.id === id);
          const accounts = svc?.accounts?.filter((a) => a.connected).map((a) => a.name) ?? [];
          return {
            id,
            connected: known && svc ? svc.connected : null,
            ...(known && accounts.length ? { accounts } : {}),
          };
        }),
      ],
      runtimes: [
        { id: 'codex', connected: known ? status.codex.connected : null },
        { id: 'claude-code', connected: known ? status.claude.connected : null },
        { id: 'hermes', connected: known ? (status.hermes?.connected ?? false) : null },
      ],
      agents: [...this.hub.summaries(), ...this.peerTasks.agents()]
        .filter((a) => !a.role)
        .map((a) => a.id)
        .filter((id) => id !== BUILDER_ID),
      roles: listRoleIds(this.opts.layout),
      peerAgents: this.peers
        .directory()
        .nodes.filter((n) => n.node !== this.peers.node)
        .flatMap((n) =>
          n.agents.map((a) => ({
            id: `${n.node}/${a.id}/${a.generation}`,
            name: a.name,
            machine: n.label,
            online: n.online,
          })),
        ),
      images: listImageIds(this.opts.layout),
      highRisk: [...HIGH_RISK_IDS],
    };
    if (!status) {
      const quick = this.quickInventory();
      inventory.connectors = quick.connectors;
      inventory.runtimes = quick.runtimes;
    }
    if (this.vm.placement === 'host') {
      const known: readonly string[] = [...PROXY_CONNECTORS, ...HOST_SERVICE_CONNECTORS];
      for (const c of inventory.connectors) if (!known.includes(c.id)) c.unsupported = true;
      for (const r of inventory.runtimes) if (r.id === 'hermes') r.unsupported = true;
    }
    this.lastInventory = inventory;
    return inventory;
  }

  /** The inventory without asking the guest: connector states from the last full one. */
  private quickInventory(): Pick<
    Inventory,
    'skills' | 'connectors' | 'runtimes' | 'agents' | 'roles' | 'servers' | 'peerAgents'
  > {
    return {
      servers: listServers(this.opts.layout.root)
        .filter((server) => server.name !== 'local')
        .map((server) => server.name),
      skills: this.skills.list(),
      connectors: this.lastInventory?.connectors ?? [],
      runtimes: this.lastInventory?.runtimes ?? [],
      agents: [...this.hub.summaries(), ...this.peerTasks.agents()]
        .filter((a) => !a.role)
        .map((a) => a.id)
        .filter((id) => id !== BUILDER_ID),
      roles: listRoleIds(this.opts.layout),
      peerAgents: this.peers
        .directory()
        .nodes.filter((n) => n.node !== this.peers.node)
        .flatMap((n) =>
          n.agents.map((a) => ({
            id: `${n.node}/${a.id}/${a.generation}`,
            name: a.name,
            machine: n.label,
            online: n.online,
          })),
        ),
    };
  }

  /** Existing agents for the builder: a summary of each and its own file. */
  private builderAgents(): BuilderAgentInfo[] {
    return listAgentIds(this.opts.layout)
      .filter((id) => id !== BUILDER_ID)
      .map((id) => {
        let summary: string;
        try {
          summary = agentSummary(resolveAgent(id, this.opts.layout));
        } catch (err) {
          summary = `does not load: ${(err as Error).message}`;
        }
        let yaml = '';
        try {
          yaml = readFileSync(agentFile(this.opts.layout, id), 'utf8');
        } catch {
          // Listed a moment ago; gone now.
        }
        return { id, summary, yaml };
      });
  }

  private async agentSettings(
    params: { agentId: string } | { proposalId: string },
  ): Promise<AgentSettings> {
    const view = await this.fileSettings(params);
    // The proxy refuses settings.yaml with an unknown id, so only known ones are shown.
    const global = this.globalHighRisk().filter((h) => HIGH_RISK_IDS.some((id) => id === h));
    if (global.length) view.fixed.highRiskGlobal = global;
    return view;
  }

  /** An agent's settings from its files (or a proposal's), without ~/.anchi/settings.yaml. */
  private async fileSettings(
    params: { agentId: string } | { proposalId: string },
  ): Promise<AgentSettings> {
    const inventory = await this.inventory();
    if ('proposalId' in params) {
      const proposal = this.proposals.get(str(params.proposalId, 'proposal', 20));
      const id = proposal.agentId;
      // A patch proposal is the agent's file as it would be: templates still apply.
      const view =
        proposal.kind === 'update'
          ? agentSettingsView(this.opts.layout, id, proposal.agentYaml)
          : settingsView({ ...parseYamlAs(proposal.agentYaml, agentLayerSchema), id });
      return { agentId: id, editable: true, ...view, inventory };
    }
    const id = str(params.agentId, 'agent', 40);
    if (id === BUILDER_ID) {
      return {
        agentId: id,
        editable: false,
        reason: 'the builder is built in; its settings are fixed',
        ...settingsView({ id }),
        inventory,
      };
    }
    try {
      return {
        agentId: id,
        editable: true,
        ...agentSettingsView(this.opts.layout, id),
        inventory,
      };
    } catch (err) {
      return {
        agentId: id,
        editable: false,
        reason: `fix the agent file first: ${(err as Error).message}`,
        ...settingsView({ id }),
        inventory,
      };
    }
  }

  private deletableId(raw: unknown): string {
    const id = idSchema.safeParse(raw);
    if (!id.success) throw new Error('invalid agent id');
    if (id.data === BUILDER_ID) throw new Error('the builder is built in and cannot be deleted');
    return id.data;
  }

  deletionPreview(raw: unknown): AgentDeletionPreview {
    const id = this.deletableId(raw);
    const tree = this.hub.agentTaskTree(id);
    const own = tree.filter((t) => t.agentId === id).length;
    let agent: ReturnType<typeof resolveAgent> | undefined;
    try {
      agent = resolveAgent(id, this.opts.layout);
    } catch {
      // A broken file can be deleted too; it just has no triggers to list.
    }
    return {
      agentId: id,
      exists: listAgentIds(this.opts.layout).includes(id),
      tasks: own,
      delegated: tree.length - own,
      running: tree.filter((t) => t.status === 'running' || t.status === 'queued').length,
      delegatedBy: delegatorsOf(this.opts.layout, id),
      delegatedByTemplates: templateDelegatorsOf(this.opts.layout, id),
      triggers: agent?.triggers.length ?? 0,
    };
  }

  /**
   * Deletes an agent and what Anchi keeps for it; see `agents.delete`. The steps on this machine
   * run first, so a guest that is not running only leaves its part for a later run.
   */
  async deleteAgent(raw: unknown, confirm: unknown): Promise<AgentDeletion> {
    const id = this.deletableId(raw);
    if (confirm !== id) throw new Error(`type the agent id "${id}" to confirm`);
    const preview = this.deletionPreview(id);
    const warnings: string[] = [];
    const editedAgents: string[] = [];
    const editedTemplates: string[] = [];
    let deletedTasks = 0;
    this.hub.beginDeleting(id);
    try {
      deletedTasks = await this.hub.deleteAgentTasks(id);
      for (const other of preview.delegatedBy) {
        try {
          removeDelegate(this.opts.layout, other, id);
          editedAgents.push(other);
        } catch (err) {
          warnings.push(`@${other} still lists @${id} as a delegate: ${(err as Error).message}`);
        }
      }
      // Templates too: every agent extending one would otherwise inherit a delegate that no
      // longer exists, and new agents from the template with it.
      for (const template of preview.delegatedByTemplates) {
        try {
          removeTemplateDelegate(this.opts.layout, template, id);
          editedTemplates.push(template);
        } catch (err) {
          warnings.push(
            `template ${template} still lists @${id} as a delegate: ${(err as Error).message}`,
          );
        }
      }
      if (preview.exists) rmSync(agentFile(this.opts.layout, id), { force: true });
      this.store.deleteTriggerState(id);
    } finally {
      this.hub.endDeleting(id);
      this.hub.reload();
      this.broadcast('tasksDeleted', {});
    }
    let vm: AgentDeletion['vm'] = null;
    try {
      void this.pruneHomes();
      vm = await this.guest.purgeAgent(id);
    } catch (err) {
      warnings.push(
        `the guest kept @${id}'s home and skills (${(err as Error).message}); delete @${id} again once it runs`,
      );
    }
    this.log(
      `agent ${id} deleted: ${deletedTasks} tasks, delegates edited in ${editedAgents.length} agents and ${editedTemplates.length} templates`,
    );
    return { agentId: id, deletedTasks, editedAgents, editedTemplates, vm, warnings };
  }

  private broadcast(method: string, params: unknown) {
    for (const peer of this.clients.values()) peer.notify(method, params);
  }

  private teamAgents() {
    return [
      ...this.hub.summaries().map((a) => ({ ...a, node: this.peers.node })),
      ...this.peerTasks.agents(),
    ];
  }

  private allApprovals() {
    return [
      ...this.approvals.list(),
      ...(this.team?.listApprovals() ?? []),
      ...(this.peerTasks?.listApprovals() ?? []),
    ];
  }

  private handlers: Handlers = {
    'peers.configure': (params) => this.peers.configure(params),
    'peers.identity': () => this.peers.identity(),
    'peers.directory': () => this.peers.directory(),
    'peers.admit': (params) => {
      this.peers.admit(peerRecordSchema.parse(params.record));
      return null;
    },
    'peers.remove': (params) => {
      this.peers.remove(peerNodeSchema.parse(params.node));
      return null;
    },
    'team.describe': (params) => this.worker.describe(params),
    'team.run': (params) => this.worker.run(params),
    'team.poll': (params) => this.worker.poll(params),
    'team.reply': (params) => this.worker.reply(params),
    'team.cancel': (params) => this.worker.cancel(params),
    'team.approve': (params) => this.worker.approve(params),
    'team.nodes': () => listServers(this.opts.layout.root).filter((node) => node.name !== 'local'),
    'team.preview': async (raw) => {
      const { agentId, execution } = z
        .strictObject({ agentId: idSchema, execution: executionSchema })
        .parse(raw);
      const description = await this.team.describe(execution);
      return this.proposals.remoteStarter(agentId, execution, description);
    },
    'daemon.status': () => ({
      pid: process.pid,
      home: this.opts.layout.root,
      startedAt: this.startedAt,
      clients: this.clients.size,
      cells: this.hub.cellCount(),
      version: APP_VERSION,
      install: this.install,
      ...this.sandboxesLeft(),
    }),
    'daemon.shutdown': () => {
      setTimeout(() => void this.stop().then(() => process.exit(0)), 50);
      return null;
    },
    'agents.list': () => this.teamAgents(),
    'agents.createPreview': (params) => this.proposals.starter(params),
    'agents.reload': () => this.hub.reload(),
    'agents.settings': async (params) => this.agentSettings(params),
    'agents.deletePreview': ({ agentId }) => this.deletionPreview(agentId),
    'agents.delete': ({ agentId, confirm }) => this.deleteAgent(agentId, confirm),
    'agents.allowHost': async ({ agentId, host }) => {
      const id = str(agentId, 'agent', 40);
      if (id === BUILDER_ID) throw new Error('the builder is built in; its settings are fixed');
      const result = allowEgressHost(this.opts.layout, id, str(host, 'host', 260), {
        inventory: await this.inventory(),
      });
      this.log(`${host} added to the egress list of ${id}`);
      this.hub.reload();
      return result;
    },
    'agents.update': async ({ agentId, patch, apply, base }) => {
      const id = str(agentId, 'agent', 40);
      if (id === BUILDER_ID) throw new Error('the builder is built in; its settings are fixed');
      const result = updateAgentFile(this.opts.layout, id, parsePatch(patch), {
        apply: apply === true,
        base: typeof base === 'string' ? base : undefined,
        inventory: await this.inventory(),
      });
      if (result.applied) {
        this.log(`settings of ${id} changed from the TUI`);
        this.hub.reload();
      }
      return result;
    },
    'tasks.create': ({ agentId, text }) => {
      this.noCells();
      const task = this.hub.createTask(str(agentId, 'agent', 100), str(text, 'text', 200_000));
      // CLI users see no Runtimes screen: say it where they look.
      if (this.guestOutdated) this.hub.notice(task.id, this.guestWarning());
      return task;
    },
    'roles.list': () => this.hub.roles(),
    'roles.get': ({ roleId }) => roleSettings(this.opts.layout, str(roleId, 'role', 40)),
    'roles.update': (params) => this.saveRole(params, false),
    'roles.create': (params) => this.saveRole(params, true),
    'workflows.list': () => this.workflows.list(),
    'workflows.start': ({ workflow, input }) => {
      this.noCells();
      if (input !== undefined && (!input || typeof input !== 'object' || Array.isArray(input)))
        throw new Error('invalid input');
      const values = Object.entries(input ?? {}).slice(0, 100);
      return this.workflows.start(
        str(workflow, 'workflow', 40),
        Object.fromEntries(
          values.map(([k, v]) => [str(k, 'input name', 40), str(v, `input ${k}`, 20_000)]),
        ),
      );
    },
    'workflows.runs': ({ limit }) =>
      this.workflows.runs(Math.min(Math.max(Number(limit) || 50, 1), 200)),
    'workflows.get': ({ runId }) => this.workflows.get(str(runId, 'run id', 40)),
    'workflows.cancel': ({ runId }) => this.workflows.cancel(str(runId, 'run id', 40)),
    'workflows.resume': ({ runId, state, note }) => {
      this.noCells();
      return this.workflows.resume(
        str(runId, 'run id', 40),
        state === undefined ? undefined : str(state, 'state', 40),
        note === undefined ? undefined : str(note, 'note', 20_000),
      );
    },
    'tasks.list': ({ agentId, limit }) =>
      this.store.listTasks(agentId, Math.min(Math.max(Number(limit) || 100, 1), 500)),
    'tasks.get': ({ taskId: id }) => this.hub.getTask(taskId(id)),
    'tasks.search': (q) =>
      this.store.search({
        agentId: q.agentId ? str(q.agentId, 'agent', 100) : undefined,
        status: q.status && STATUSES.includes(q.status) ? q.status : undefined,
        text: q.text ? str(q.text, 'text', 200) : undefined,
        since: typeof q.since === 'number' ? q.since : undefined,
        until: typeof q.until === 'number' ? q.until : undefined,
        limit: typeof q.limit === 'number' ? q.limit : undefined,
        offset: typeof q.offset === 'number' ? q.offset : undefined,
      }),
    'tasks.tree': ({ taskId: id }) => this.store.tree(this.hub.getTask(taskId(id)).rootId),
    'tasks.sandbox': ({ taskId: id }) => this.hub.sandboxOf(taskId(id)),
    'tasks.delete': async ({ taskId: id }) => {
      const deleted = await this.hub.deleteTask(taskId(id));
      const pruned = this.pruneHomes();
      this.broadcast('tasksDeleted', {});
      // Long enough to remove one; what takes longer goes on in the background.
      await within(DELETE_WAIT_MS, pruned, () => {}).catch(() => {});
      return { deleted, ...this.sandboxesLeft() };
    },
    'tasks.send': ({ taskId: id, text }) => {
      this.noCells();
      const task = this.hub.getTask(taskId(id));
      if (task.teamOrigin) throw new Error('Continue this team task on its coordinator.');
      if (task.peer?.kind === 'execution' && task.peer.root.node !== this.peers.node)
        throw new Error('Continue this peer task through its originating task.');
      return this.hub.sendTask(task.id, str(text, 'text', 200_000));
    },
    'tasks.audit': async ({ taskId: id }) => {
      const task = this.hub.getTask(taskId(id));
      if (task.peer?.kind === 'mirror')
        throw new Error(
          'View the egress audit on the execution machine; raw audit logs remain there.',
        );
      if (task.execution)
        throw new Error(
          `View this task's egress audit on ${task.execution.server}, under @${task.execution.agent}; raw audit logs remain on the execution node.`,
        );
      const scan = this.store
        .events(task.id)
        .map((e) => e.event)
        .filter((e) => e.type === 'notice' && e.text.startsWith('credential scan'))
        .map((e) => (e as { text: string }).text)
        .at(-1);
      let live: Awaited<ReturnType<Guest['audit']>> | null = null;
      try {
        live = await this.guest.audit(task.id);
        if (this.store.getTask(task.id)) this.store.saveAuditRows(task.id, live.rows);
      } catch (err) {
        if (!this.store.auditRows(task.id).length) throw err;
      }
      return summarizeAudit(
        task.id,
        mergeAuditRows(live, this.store.auditRows(task.id)),
        scan ?? null,
      );
    },
    'tasks.retry': ({ taskId: id, fresh }) => {
      this.noCells();
      const task = this.hub.getTask(taskId(id));
      if (task.teamOrigin) throw new Error('Retry this team task on its coordinator.');
      if (task.peer?.kind === 'execution' && task.peer.root.node !== this.peers.node)
        throw new Error('Retry this peer task through its originating task.');
      return this.hub.retryTask(task.id, fresh === true);
    },
    'tasks.cancel': ({ taskId: id }) => {
      this.hub.cancelTask(taskId(id));
      return null;
    },
    'tasks.events': ({ taskId: id, afterSeq, limit }) =>
      this.store.events(
        taskId(id),
        Number(afterSeq) || 0,
        Math.min(Math.max(Number(limit) || EVENTS_PAGE_LIMIT, 1), EVENTS_PAGE_LIMIT),
      ),
    'tasks.wait': ({ taskId: id }) => this.hub.wait(taskId(id)),
    'tasks.scan': async ({ taskId: id }) => {
      const task = taskId(id);
      if (!this.hub.liveTasks().includes(task)) {
        throw new Error('the task has no live cell; scan within the idle timeout after a turn');
      }
      return this.guest.scan(task);
    },
    'setup.status': async () => {
      const status = await this.readSetupStatus();
      this.noteSetup(status);
      return { ...status, preparing: this.preparing, placement: this.vm.placement };
    },
    'host.status': async (params) => {
      z.strictObject({}).parse(params ?? {});
      return this.hostStatusNow();
    },
    'sandboxes.status': async (params) => {
      z.strictObject({}).parse(params ?? {});
      return (this.vm instanceof HostTransport && (await this.vm.sandboxes?.status())) || [];
    },
    'sandboxes.settings': (params) => {
      z.strictObject({}).parse(params ?? {});
      this.hostOnly();
      return this.sandboxInfo();
    },
    'sandboxes.update': async (params) => {
      this.hostOnly();
      writeSandboxSettings(this.opts.layout, params);
      await this.applySandboxes();
      const info = this.sandboxInfo();
      this.log(`sandboxes: cloud ${info.cloud ?? 'off'}, task agents ${info.taskAgents}`);
      return info;
    },
    'host.enable': async (params) => {
      z.strictObject({}).parse(params ?? {});
      const vm = this.hostOnly();
      await this.startHostServices();
      if (!this.hostServices?.running())
        throw new Error('HOST_NOT_RUNNING: install the host placement first (anchi setup install)');
      const { excludedCommands } = enableHost(
        vm.paths,
        hostFiles(),
        await this.grantedConnectors(),
      );
      await this.registerHost();
      this.log(
        `host placement enabled${excludedCommands.length ? ` (Claude Code excludedCommands: ${excludedCommands.length})` : ''}`,
      );
      return this.hostStatusNow();
    },
    'host.disable': async (params) => {
      z.strictObject({}).parse(params ?? {});
      const vm = this.hostOnly();
      if (disableHost(vm.paths)) this.log('host placement disabled');
      return this.hostStatusNow();
    },
    'setup.prepare': async (params) => {
      const { runtime } = z
        .strictObject({ runtime: runtimeSchema, confirm: z.literal(true) })
        .parse(params);
      if (this.preparing || this.setup.running)
        throw new Error('Environment setup is already running.');
      this.preparing = runtime;
      try {
        await prepareEnvironment(
          runtime,
          () => setupStatus(this.guest, this.vm, this.services),
          async (action) => {
            await this.beforeSetupStep(action);
            await this.setup.run(action, (line) => this.broadcast('setup', { action, line }));
            if (action === 'install' || action === 'vm-start') await this.startHostServices();
          },
          async (selected) => {
            this.broadcast('setup', {
              action: 'install',
              line: `Preparing ${selected} runtime image`,
            });
            await this.guest.buildImage(`runtime-${selected}`, 'runtime');
          },
        );
        await this.syncHostLogins();
        const status = await this.readSetupStatus();
        this.noteSetup(status);
        return status;
      } finally {
        this.preparing = undefined;
      }
    },
    'setup.claudeSignIn': async (params) => {
      z.strictObject({}).parse(params ?? {});
      // The token exists once, in the sign-in's output: without a vault to take it, it is lost.
      if (!(await this.guest.vaultStatus().catch(() => ({ unlocked: false }))).unlocked) {
        throw new Error('Prepare the environment first: the vault that keeps the token is locked.');
      }
      const { url, codeRequired, done } = await this.claudeSignIn.start();
      void done.then(
        () => this.broadcast('claudeSignIn', { state: 'done' }),
        (err: Error) => {
          if (err.message.startsWith(CLAUDE_SIGN_IN_CANCELLED)) return;
          this.broadcast('claudeSignIn', { state: 'failed', message: err.message.slice(0, 300) });
        },
      );
      return { url, codeRequired };
    },
    'setup.claudeSignInCode': async (params) => {
      const { code } = z.strictObject({ code: z.string().max(500) }).parse(params);
      this.claudeSignIn.submitCode(code.trim());
      return { ok: true as const };
    },
    'setup.claudeSignInCancel': async (params) => {
      z.strictObject({}).parse(params ?? {});
      await this.claudeSignIn.cancel();
      return { ok: true as const };
    },
    'setup.importClaude': async ({ token }) => {
      await this.hostLoginSync;
      await this.guest.importClaude(str(token, 'token', 500).trim());
      void this.refreshSetup();
      return claudeStatus(this.guest);
    },
    'setup.importHermes': async ({ baseUrl, apiKey, model }) => {
      await this.guest.importHermes(
        str(baseUrl, 'baseUrl', 300).trim(),
        str(apiKey, 'apiKey', 500).trim(),
        str(model, 'model', 100).trim(),
      );
      void this.refreshSetup();
      return hermesStatus(this.guest);
    },
    'setup.codexSignIn': async (params) => {
      z.strictObject({}).parse(params ?? {});
      const { verificationUrl, userCode, done } = await this.codexSignIn.start();
      void done.then(
        async () =>
          this.broadcast('codexSignIn', {
            state: 'done',
            imported: await this.importSignedInCodex(),
          }),
        (err: Error) => {
          // A cancelled or replaced sign-in ends silently: the client asked for it.
          if (err.message.startsWith(SIGN_IN_CANCELLED)) return;
          this.broadcast('codexSignIn', { state: 'failed', message: err.message.slice(0, 300) });
        },
      );
      return { verificationUrl, userCode };
    },
    'setup.codexSignInCancel': async (params) => {
      z.strictObject({}).parse(params ?? {});
      await this.codexSignIn.cancel();
      return { ok: true as const };
    },
    'setup.importCodex': async () => {
      await this.hostLoginSync;
      const login = readHostCodexLogin(this.hostLogins.codexFile);
      await this.guest.importCodex(login.accessToken, login.accountId);
      void this.refreshSetup();
      return codexStatus(this.guest);
    },
    'setup.run': async ({ action }) => {
      if (this.preparing) throw new Error('Environment setup is already running.');
      if (!SETUP_ACTIONS.includes(action)) throw new Error('unknown setup step');
      this.log(`setup ${action} started`);
      await this.beforeSetupStep(action);
      await this.setup.run(action, (line) => this.broadcast('setup', { action, line }));
      this.log(`setup ${action} done`);
      if (action === 'install' || action === 'vm-start') await this.startHostServices();
      await this.syncHostLogins();
      const status = await this.readSetupStatus();
      this.noteSetup(status);
      return status;
    },
    'connectors.set': async (params) => {
      const secret = connectorSecret(params);
      // Keys entered by hand replace a profile the daemon was refreshing.
      if (secret.id !== 'aws') return this.connect(secret);
      this.setAwsProfile(undefined);
      const status = await this.connect(secret);
      this.awsRestored();
      return status;
    },
    'connectors.importGh': async () =>
      this.connect({ id: 'github', token: await ghToken(this.hostRun) }),
    'connectors.awsProfile': async ({ profile }) => {
      const name = str(profile, 'profile', 64);
      if (!AWS_PROFILE.test(name)) throw new Error('invalid AWS profile name');
      const exported = await awsExport(name, this.hostRun);
      const { expiresAt, ...secret } = exported;
      const status = await this.connect({ id: 'aws', ...secret }, expiresAt);
      const login = await awsLoginCommand(name, this.hostRun);
      this.setAwsProfile({ profile: name, expiresAt, login });
      this.awsRestored();
      return { ...status, profile: name };
    },
    'connectors.remove': async ({ id }) => {
      if (!CONNECTOR_IDS.includes(id)) throw new Error('unknown connector');
      await this.guest.removeConnector(id);
      if (id === 'aws') this.setAwsProfile(undefined);
      await this.registerHost();
      return this.connectorStatus(id);
    },
    'builder.proposal': ({ proposalId }) => this.proposals.get(str(proposalId, 'proposal', 20)),
    'builder.apply': ({ proposalId }) => {
      const { imageId } = this.proposals.apply(str(proposalId, 'proposal', 20));
      const agents = this.hub.reload();
      if (imageId) this.log(`image "${imageId}" will be built on the first task that uses it`);
      return agents;
    },
    'approvals.list': () => this.allApprovals(),
    'triggers.list': () => this.triggers.list(),
    'skills.list': () => this.skills.list(),
    'usage.quota': () => this.quota(),
    'access.summary': async ({ since }) => {
      const from = typeof since === 'number' && since >= 0 ? since : Date.now() - 7 * 86_400_000;
      // Finished cells' rows are saved; running ones are read now (and saved).
      let partial = false;
      for (const id of this.hub.liveTasks()) {
        try {
          const live = await this.guest.audit(id);
          if (this.store.getTask(id)) this.store.saveAuditRows(id, live.rows);
        } catch {
          partial = true;
        }
      }
      return summarizeAccess(this.store.auditRowsSince(from), from, partial);
    },
    'usage.summary': ({ since, by }) => {
      const group = by ?? 'agent';
      if (!['agent', 'runtime', 'model', 'day'].includes(group))
        throw new Error('unknown grouping');
      const from = typeof since === 'number' && since >= 0 ? since : Date.now() - 30 * 86_400_000;
      return this.store.usageSummary(from, group);
    },
    'services.setToken': async ({ id, token }) => {
      await this.services.setToken(serviceId(id), str(token, 'token', 500).trim());
      return null;
    },
    'services.disconnect': async ({ id, account }) => {
      await this.services.disconnect(serviceId(id), optionalAccount(account));
      return null;
    },
    'services.setMode': async ({ id, mode }) => {
      if (mode !== 'auto' && mode !== 'ask') throw new Error('mode is auto or ask');
      await this.services.setMode(serviceId(id), mode);
      return null;
    },
    'services.googleClient': async ({ json }) => {
      await this.services.setGoogleClient(str(json, 'client JSON', 16_384));
      return null;
    },
    'services.redditClient': async (params) => {
      const { clientId, developerUsername } = z
        .strictObject({
          clientId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
          developerUsername: z.string().regex(/^[A-Za-z0-9_-]{3,20}$/),
        })
        .parse(params);
      await this.services.setRedditClient(clientId, developerUsername);
      return null;
    },
    'services.redditLogin': async (params) => {
      z.strictObject({}).parse(params);
      return { url: await this.services.redditLogin() };
    },
    'services.xClient': async (params) => {
      const { clientId } = z
        .strictObject({ clientId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/) })
        .parse(params);
      await this.services.setXClient(clientId);
      return null;
    },
    'services.xLogin': async (params) => {
      z.strictObject({}).parse(params);
      return { url: await this.services.xLogin() };
    },
    'services.googleLogin': async ({ id, account }) => ({
      url: await this.services.googleLogin(serviceId(id), optionalAccount(account)),
    }),
    'services.removeGoogleClient': async () => {
      await this.services.removeGoogleClient();
      return null;
    },
    'skills.add': async ({ source, id }) => {
      const result = await this.skills.add(
        str(source, 'source', 500),
        id ? str(id, 'id', 40) : undefined,
      );
      this.hub.reload();
      return result;
    },
    'skills.remove': ({ id }) => {
      this.skills.remove(str(id, 'id', 40));
      this.hub.reload();
      return null;
    },
    'approvals.decide': async ({ id, allow }) => {
      if (await this.peerTasks.decide(str(id, 'approval', 40), allow === true)) return null;
      if (await this.team.decide(str(id, 'approval', 40), allow === true)) return null;
      const a = this.approvals.list().find((x) => x.id === id);
      await this.approvals.decide(str(id, 'approval', 40), allow === true, this.guest);
      if (a)
        this.hub.notice(a.task, `${allow === true ? '✓ approved' : '✗ denied'}: ${a.operation}`);
      return null;
    },
    'builder.revise': async ({ proposalId, patch }) => {
      await this.inventory();
      return this.proposals.revise(str(proposalId, 'proposal', 20), parsePatch(patch));
    },
    'skills.checkUpdate': ({ id }) => this.skills.checkUpdate(str(id, 'id', 40)),
    'skills.update': async ({ id, commit }) => {
      const skill = await this.skills.update(str(id, 'id', 40), str(commit, 'commit', 40));
      this.hub.reload();
      return skill;
    },
    'builder.discard': ({ proposalId }) => {
      this.proposals.discard(str(proposalId, 'proposal', 20));
      return null;
    },
  };

  /** Stores a credential, verifies it with the service and records the account it reports. */
  private async connect(
    secret: ConnectorSecret,
    expiresAt?: number | null,
  ): Promise<ConnectorStatus> {
    await this.guest.setConnector(secret, expiresAt);
    let account: string;
    try {
      account = await this.guest.verifyConnector(secret.id);
    } catch (err) {
      // A credential the service refuses is removed rather than left to fail inside tasks.
      await this.guest.removeConnector(secret.id).catch(() => {});
      throw new Error(`${secret.id} did not accept the credential: ${(err as Error).message}`);
    }
    await this.guest.setConnectorAccount(secret.id, account);
    // Host sessions get the new connector's grant at once.
    await this.registerHost();
    return this.connectorStatus(secret.id);
  }

  private async connectorStatus(id: ConnectorStatus['id']): Promise<ConnectorStatus> {
    const status = (await connectorStatuses(this.guest)).find((c) => c.id === id)!;
    if (id !== 'aws') return status;
    const loginEnded = this.awsLoginEnded();
    return {
      ...status,
      profile: this.hostConnectors().aws?.profile ?? null,
      ...(loginEnded ? { loginEnded } : {}),
    };
  }

  private hostConnectors() {
    return readHostConnectors(hostConnectorsFile(this.opts.layout.root));
  }

  private setAwsProfile(aws: HostConnectors['aws']) {
    const value = this.hostConnectors();
    if (aws) value.aws = aws;
    else delete value.aws;
    writeHostConnectors(hostConnectorsFile(this.opts.layout.root), value);
  }

  /**
   * Imports the AWS profile's temporary credentials again shortly before they end. The host AWS
   * CLI renews them while the user's login lasts; after that the user logs in again, and the
   * next attempt, a minute later at most, finds it.
   */
  refreshAws(now = Date.now()): Promise<void> {
    this.awsRefresh ??= this.renewAws(now).finally(() => (this.awsRefresh = undefined));
    return this.awsRefresh;
  }

  private async renewAws(now: number): Promise<void> {
    const aws = this.hostConnectors().aws;
    if (!aws || aws.expiresAt === null || aws.expiresAt - now > AWS_REFRESH_AHEAD_MS) return;
    try {
      const { expiresAt, ...secret } = await awsExport(aws.profile, this.hostRun);
      if (expiresAt !== null && expiresAt <= now) throw new Error('the AWS CLI has expired ones');
      // The CLI keeps its own until a few minutes before they end.
      if (expiresAt === aws.expiresAt) return void (this.awsRefreshFailing = false);
      // Connected by hand or removed meanwhile.
      if (this.hostConnectors().aws?.profile !== aws.profile) return;
      await this.guest.setConnector({ id: 'aws', ...secret }, expiresAt);
      this.setAwsProfile({ ...aws, expiresAt });
      this.awsRefreshFailing = false;
      this.log(`aws credentials of profile ${aws.profile} refreshed`);
      // Only the label: a network that is down for a moment must not end the connection.
      await this.guest
        .verifyConnector('aws')
        .then((account) => this.guest.setConnectorAccount('aws', account))
        .catch((err: Error) => this.log(`aws account not checked: ${err.message}`));
      this.awsRestored();
    } catch (err) {
      if (this.awsRefreshFailing) return;
      this.awsRefreshFailing = true;
      this.log(`aws refresh failed: ${(err as Error).message}`);
      const login = await awsLoginCommand(aws.profile, this.hostRun);
      if (this.hostConnectors().aws?.profile !== aws.profile) return;
      this.setAwsProfile({ ...aws, login });
      if (!this.opts.quiet) void desktopNotify('Anchi: AWS login has ended', this.awsHint());
    }
  }

  private awsHint(): string {
    const aws = this.hostConnectors().aws;
    if (!aws) return 'AWS is not connected: run `anchi setup connector aws --profile <name>`.';
    return aws.login
      ? `Run \`${aws.login}\` on the computer the daemon runs on.`
      : `Renew the credentials of AWS profile ${aws.profile} on the computer the daemon runs on.`;
  }

  private async saveRole(
    { roleId, patch, apply, base }: Methods['roles.update'][0],
    create: boolean,
  ): Promise<RoleUpdate> {
    const id = str(roleId, 'role', 40);
    const result = updateRoleFile(this.opts.layout, id, patch, {
      apply: apply === true,
      base: typeof base === 'string' ? base : undefined,
      inventory: await this.inventory(),
      create,
    });
    if (result.applied) {
      this.log(`role ${id} ${create ? 'made' : 'changed'} from the app`);
      this.hub.reload();
    }
    return result;
  }

  /** The profile whose credentials the daemon cannot renew until the user logs in again. */
  private awsLoginEnded(): ConnectorStatus['loginEnded'] {
    const aws = this.hostConnectors().aws;
    if (!aws || !(this.awsRefreshFailing || this.awsEnded())) return undefined;
    return { profile: aws.profile, command: aws.login ?? null };
  }

  /** Why AWS cannot be used now, or null as far as the daemon knows. */
  private awsEnded(): string | null {
    const aws = this.hostConnectors().aws;
    if (!aws || aws.expiresAt === null || aws.expiresAt > Date.now()) return null;
    return `AWS credentials have ended and could not be renewed. ${this.awsHint()} The workflow then goes on by itself.`;
  }

  /** The proxy refused a task's AWS request for want of a credential. */
  private async awsUnavailable(taskId: string): Promise<void> {
    // After sleep the login may still be good and only the credentials old.
    await this.refreshAws();
    if (this.stopping || !this.store.getTask(taskId)) return;
    const connected = (await this.connectorStatus('aws').catch(() => undefined))?.connected;
    const reason =
      this.awsEnded() ??
      (connected === false ? `${this.awsHint()} The workflow then goes on by itself.` : null);
    if (!reason) return;
    if (!this.workflows.loginNeeded(taskId, reason) && !this.awsNoted.has(taskId)) {
      this.awsNoted.add(taskId);
      this.hub.notice(taskId, `⚠ AWS refused: ${this.awsHint()}`);
    }
  }

  private awsRestored(): void {
    this.awsRefreshFailing = false;
    this.awsNoted.clear();
    this.workflows.loginRestored();
  }

  /** Closes cells left behind by a previous daemon. A VM that is not up yet is not an error. */
  private async reapCells(): Promise<void> {
    try {
      const reaped = await this.guest.reap();
      if (reaped.length) this.log(`reaped orphaned cells: ${reaped.join(', ')}`);
    } catch (err) {
      this.log(`cell reap skipped: ${(err as Error).message}`);
    }
  }

  async start(): Promise<void> {
    const { layout } = this.opts;
    for (const dir of [layout.root, layout.runDir, layout.dataDir, layout.agentsDir]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const existing = await tryConnect(layout);
    if (existing) {
      existing.close();
      throw new Error(`another daemon is already listening on ${layout.socketFile}`);
    }
    if (existsSync(layout.socketFile)) rmSync(layout.socketFile);

    // Cells from a previous daemon cannot be reattached: their runner channel was its stdio.
    if (this.opts.reap !== false) await this.reapCells();
    // Which runtime the builder gets and whether the guest is outdated, before any client asks.
    // The vault key is on this machine: unlock, and on a host placement start the services first.
    void this.startHostServices()
      .then(() => this.unlockServerVault())
      .then(() => this.refreshSetup());
    this.hub.recoverInterrupted();
    this.workflows.recoverAll();
    await this.peers.start();
    this.peerTasks.start();

    this.server = createServer((socket) => {
      const clientId = randomBytes(4).toString('hex');
      const peer = new Peer(socket, async (method, params) => {
        // Own keys only: `constructor` or `toString` would otherwise find Object's.
        const handler = Object.hasOwn(this.handlers, method)
          ? (this.handlers[method as MethodName] as (p: unknown, c: string) => unknown)
          : undefined;
        if (!handler) throw new Error(`unknown method ${method}`);
        return handler(params, clientId);
      });
      this.clients.set(clientId, peer);
      peer.on('close', () => this.clients.delete(clientId));
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(layout.socketFile, () => resolve());
    });
    chmodSync(layout.socketFile, 0o600);
    this.watchConfig();
    if (this.opts.approvals !== false) this.approvals.start();
    if (this.opts.triggers !== false && this.runsTasks()) this.triggers.start();
    void this.pushEgressSettings();
    if (this.opts.hostLoginSync !== false) {
      void this.syncHostLogins();
      this.hostLoginTimer = setInterval(() => void this.syncHostLogins(), 5 * 60_000);
      this.hostLoginTimer.unref();
      for (const file of [this.hostLogins.codexFile, this.hostLogins.claudeFile]) {
        try {
          this.watchers.push(
            watch(dirname(file), (_e, name) => {
              if (String(name) === basename(file)) {
                clearTimeout(this.hostLoginDebounce);
                this.hostLoginDebounce = setTimeout(() => void this.syncHostLogins(), 1000);
                this.hostLoginDebounce.unref();
              }
            }),
          );
        } catch {
          // A CLI not installed yet is picked up by the timer.
        }
      }
    }
    // Retention: finished tasks older than the configured number of days.
    const purge = () => {
      const n = this.hub.purge(this.retentionDays());
      void this.pruneHomes();
      if (n) this.log(`retention: deleted ${n} task(s) older than ${this.retentionDays()} days`);
    };
    purge();
    this.purgeTimer = setInterval(purge, 6 * 3600_000);
    this.purgeTimer.unref();
    this.sweepTimer = setInterval(() => {
      if (this.vm instanceof HostTransport) this.vm.sandboxes?.reap();
    }, 10 * 60_000);
    this.sweepTimer.unref();
    this.awsTimer = setInterval(() => void this.refreshAws(), AWS_REFRESH_EVERY_MS);
    // The user may have logged in again while no daemon ran.
    void this.refreshAws().then(() => {
      if (!this.stopping && this.hostConnectors().aws && !this.awsEnded()) this.awsRestored();
    });
    this.awsTimer.unref();
    this.log(`daemon ${process.pid} listening on ${layout.socketFile}`);
  }

  /** Reloads agents when any configuration file changes. */
  private watchConfig() {
    const { layout } = this.opts;
    let timer: NodeJS.Timeout | undefined;
    const onChange = () => {
      clearTimeout(timer);
      timer = setTimeout(() => this.hub.reload(), 300);
    };
    for (const dir of [layout.agentsDir, layout.templatesDir, layout.imagesDir, layout.rolesDir]) {
      if (!existsSync(dir)) continue;
      try {
        this.watchers.push(
          watch(dir, (_e, name) => name && /\.ya?ml$|\.md$/.test(String(name)) && onChange()),
        );
      } catch {
        // Watching is a convenience; `agents.reload` still works.
      }
    }
    let settingsTimer: NodeJS.Timeout | undefined;
    try {
      this.watchers.push(
        watch(layout.root, (_e, name) => {
          if (String(name) !== 'settings.yaml') return;
          clearTimeout(settingsTimer);
          settingsTimer = setTimeout(() => {
            void this.pushEgressSettings();
            void this.applySandboxes();
            // A higher maxCells lets tasks waiting for a cell start now.
            this.hub.roomChanged();
          }, 300);
        }),
      );
    } catch {
      // Settings also apply at the next start.
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.workflows.stop();
    this.hub.suspend();
    this.worker.stop();
    await this.team.stop();
    await this.peers.stop();
    await this.peerTasks.stop();
    clearTimeout(this.hostLoginDebounce);
    await this.codexSignIn.cancel();
    await this.claudeSignIn.cancel();
    await this.hostLoginSync;
    await this.hub.shutdown();
    this.approvals.stop();
    this.hostServices?.stop();
    this.triggers.stop();
    this.services.stop();
    clearInterval(this.purgeTimer);
    clearInterval(this.hostLoginTimer);
    clearInterval(this.awsTimer);
    clearInterval(this.sweepTimer);
    for (const w of this.watchers) w.close();
    for (const p of this.clients.values()) p.close();
    await new Promise<void>((resolve) =>
      this.server ? this.server.close(() => resolve()) : resolve(),
    );
    if (existsSync(this.opts.layout.socketFile)) rmSync(this.opts.layout.socketFile);
    this.store.close();
  }
}
