import type { PeerTaskInfo, PeerDirectory, PeerNetworkConfig, PeerRecord } from './peers.ts';
import type { RuntimeId } from './cell.ts';
import type { RuntimeEvent } from './events.ts';
import type {
  Execution,
  TeamDescription,
  TeamKey,
  TeamOrigin,
  TeamReply,
  TeamRun,
  TeamSnapshot,
} from './team.ts';

/**
 * Daemon ⇄ client (TUI, CLI): JSON-RPC over the daemon's Unix socket, mode 0600 in the
 * user's Anchi home. Request `{id, method, params}`, response `{id, result}` or
 * `{id, error: {message}}`, notification `{method, params}`.
 */

export type TaskStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

export interface TaskRow {
  peer?: PeerTaskInfo;
  /** Actual execution location, if this task belongs to a remote team member. */
  execution?: Execution;
  /** Trusted coordinator provenance of an execution-node task. */
  teamOrigin?: TeamOrigin;
  id: string;
  agentId: string;
  /** What started the task: `user`, `delegation`, `schedule` or `poll`. */
  trigger: string;
  title: string;
  status: TaskStatus;
  /** Runtime thread, once the first turn has started. */
  resumeId: string | null;
  /**
   * The runtime the task runs on, set when its first turn starts; its session belongs to that
   * runtime. A built-in agent's task keeps running on it when the agent's runtime changes
   * later; for other agents such a change refuses follow-ups (`anchi retry --fresh` starts
   * over). Optional for clients connected to an older daemon.
   */
  runtime?: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  /** Final message of the last turn, or the error. Agent-originated text. */
  result: string | null;
  /** URLs found in the result, for the task list. */
  links: string[];
  /** Delegation: the task that started this one, the root of its tree and its depth (root 0). */
  parentId: string | null;
  rootId: string;
  depth: number;
  /** Turns run and model tokens used, summed over the task's turns. */
  turns: number;
  inputTokens: number;
  outputTokens: number;
}

/** Where a task runs and what becomes of its files; for daemons that run tasks in sandboxes. */
export interface TaskSandbox {
  /** The daemon's computer, or a remote machine. */
  place: 'local' | 'remote';
  /** Its files and conversation are saved on the daemon's computer when its sandbox closes. */
  keepsFiles: boolean;
  /** Its sandbox is gone with everything in it: a reply goes on in an empty one. */
  emptied: boolean;
}

/** Task search: every field narrows the result. */
export interface TaskQuery {
  agentId?: string;
  status?: TaskStatus;
  /** Words found in the title or the result. */
  text?: string;
  /** Created at or after / before (ms since the epoch). */
  since?: number;
  until?: number;
  limit?: number;
  offset?: number;
}

export interface StoredEvent {
  seq: number;
  ts: number;
  event: RuntimeEvent;
}

export type AgentStatus = 'idle' | 'working' | 'error';

export interface AgentSummary {
  node?: string;
  peer?: { node: string; agent: string; machine: string; online: boolean };
  /** Task agents are made from it by a conductor; the user gives it no tasks. */
  role?: boolean;
  /** Those of its queued, running and kept tasks whose sandbox is not on the daemon's computer. */
  remoteTasks?: string[];
  /** Its tasks that have ended but whose sandbox could not be removed yet; a remote one is billed. */
  kept?: string[];
  execution?: Execution;
  id: string;
  name: string;
  description?: string;
  runtime?: string;
  model?: string;
  image?: string;
  connectors: string[];
  sandbox?: string;
  status: AgentStatus;
  /** Turns running now, up to `maxTasks`. */
  running: number;
  /** Turns waiting for one of the agent's `maxTasks` slots. */
  queued: number;
  /** How many of the agent's tasks run at the same time. */
  maxTasks: number;
  /** Number of schedule and polling triggers. */
  triggers?: number;
  delegates?: string[];
  skills?: string[];
  /** Configuration error; the agent cannot run until it is fixed. */
  error?: string;
  file: string;
}

/** Connectors whose credential is one token, which the egress proxy injects. */
export const TOKEN_CONNECTOR_IDS = [
  'github',
  'linear',
  'posthog',
  'sentry',
  'firecrawl',
  'figma',
  'discord',
] as const;
export type TokenConnectorId = (typeof TOKEN_CONNECTOR_IDS)[number];
export type ConnectorId = TokenConnectorId | 'aws';
/** Every proxy connector, in the order clients list them. */
export const CONNECTOR_IDS: readonly ConnectorId[] = [
  'github',
  'aws',
  'linear',
  'posthog',
  'sentry',
  'firecrawl',
  'figma',
  'discord',
];

export interface ConnectorStatus {
  id: ConnectorId;
  connected: boolean;
  /** Non-secret label, such as the GitHub login or AWS account id. */
  account: string | null;
  /** AWS only: the host profile whose temporary credentials the daemon keeps refreshed. */
  profile?: string | null;
  /**
   * AWS only: the profile's login has ended, so its credentials cannot be renewed until the user
   * logs in again on the daemon's computer; with the command for that where it is known.
   */
  loginEnded?: { profile: string; command: string | null };
}

/**
 * Setup steps the daemon runs for the user: `vm-start` starts a stopped guest (the host
 * placement's services process; a remote server is always running); `install` installs the
 * trusted services and the agent team on a remote server and builds the base image (nothing to
 * install on the host placement); `vault-init` and `vault-unlock` use the vault key on the
 * daemon's machine (read by `scripts/vault.mjs` in its own process, never by the daemon).
 */
export type SetupAction = 'vm-start' | 'install' | 'vault-init' | 'vault-unlock';
export const SETUP_ACTIONS: readonly SetupAction[] = [
  'vm-start',
  'install',
  'vault-init',
  'vault-unlock',
];

export interface RuntimeAccountStatus {
  runtime: 'codex';
  connected: boolean;
  accountId: string | null;
  expiresAt: number | null;
}

/** Claude Code credential in the vault: a subscription token or an API key. */
export interface ClaudeAccountStatus {
  runtime: 'claude-code';
  connected: boolean;
  kind: 'oauth' | 'api_key' | null;
  /** Host login expiry in ms; null for manually supplied tokens and API keys. */
  expiresAt?: number | null;
}

/**
 * Hermes's model endpoint in the vault: an OpenAI-compatible base URL, API key and default
 * model. The key never leaves the vault; the base URL and model are shown.
 */
export interface HermesAccountStatus {
  runtime: 'hermes';
  connected: boolean;
  baseUrl: string | null;
  model: string | null;
}

/** Connectors served by trusted services in the VM (formerly set up in the desktop app). */
export type ServiceConnectorId = 'gmail' | 'drive' | 'notion' | 'slack' | 'x' | 'reddit';

/** A named Google account of Gmail or Drive (`default` unless the user named it). */
export interface ServiceAccountStatus {
  /** Slug agents refer to in `accounts: {gmail: work}`. */
  name: string;
  connected: boolean;
  /** Label the service reported, such as the email address. */
  account: string | null;
  reauthRequired: boolean;
  /** Disconnected, but Google has not confirmed the revocation; disconnect again to retry. */
  revocationPending: boolean;
}

export interface ServiceConnectorStatus {
  /** Remote revocation still needs a retry; local access is already removed. */
  revocationPending?: boolean;
  id: ServiceConnectorId;
  /** Any account connected. */
  connected: boolean;
  /** The default account's label, else the first connected account's. */
  account: string | null;
  /** Google: the refresh token stopped working; sign in again. */
  reauthRequired: boolean;
  /** `ask`: every write waits for approval. */
  mode: 'auto' | 'ask';
  /** Gmail and Drive: their accounts, by name; empty for Notion, Slack and X. */
  accounts: ServiceAccountStatus[];
}

/** `user`: imported by the user (takes precedence); `builtin`: shipped with Anchi. */
export type GoogleClientSource = 'user' | 'builtin' | null;

export interface HostLoginStatus {
  installed: boolean;
  state: 'ready' | 'missing' | 'expired' | 'unavailable' | 'disabled';
}

export interface SetupStatus {
  /** This daemon supports one continuous preparation operation. */
  quickSetup?: boolean;
  /** Preparation continues in the daemon if its client disconnects. */
  preparing?: RuntimeId;
  /** Installed runtime layers. */
  preparedRuntimes?: RuntimeId[];
  /** Host discovery metadata only; access and refresh tokens never appear in status. */
  hostLogins?: { codex: HostLoginStatus; claude: HostLoginStatus };
  /** Host-only readiness; optional for clients connected to an older daemon. */
  vaultKeyPresent?: boolean;
  host?: { platform: string; missing: string[]; installHint: string };
  /**
   * Where the guest is: `local` (the daemon is on a remote server with cells) or `host` (no
   * guest; the proxy and the vault run on this computer, see `host.status`). Optional for
   * clients connected to an older daemon.
   */
  placement?: 'local' | 'host';
  /**
   * Whether the guest answers: a remote server is always `running`; the host placement is
   * `running` while its services process is, `stopped` otherwise.
   */
  vm: 'missing' | 'stopped' | 'running' | 'unknown';
  vaultUnlocked: boolean;
  installed: boolean;
  codex: RuntimeAccountStatus;
  claude: ClaudeAccountStatus;
  /** Optional for clients connected to an older daemon. */
  hermes?: HermesAccountStatus;
  connectors: ConnectorStatus[];
  services: ServiceConnectorStatus[];
  /** Whether a Google OAuth client is available (needed for Gmail and Drive). */
  googleClient: boolean;
  /** A user-supplied X native app Client ID is stored in the vault. */
  xClient?: boolean;
  /** A Reddit installed app Client ID and developer username are stored in the vault. */
  redditClient?: boolean;
  /** Where that client comes from; optional for clients connected to an older daemon. */
  googleClientSource?: GoogleClientSource;
  /**
   * The guest runs but could not be asked (the message of the first guest command that failed);
   * the fields that come from the guest are then unknown, not false.
   */
  error?: string;
  /** This Anchi's version. Optional for clients connected to an older daemon. */
  appVersion?: string;
  /**
   * The Anchi version that installed the VM's components (`anchi-cell version`); null when the
   * VM is not running or the guest predates the command.
   */
  guestVersion?: string | null;
  /**
   * The VM's components were installed by another Anchi version (or one too old to say): run
   * `anchi setup install` to update them.
   */
  guestOutdated?: boolean;
}

/**
 * The host placement: no VM; Anchi's proxy, vault and approvals on this computer for the
 * user's own Claude Code and Codex, under their sandboxes (docs/HOST_PLACEMENT.md).
 */
export interface HostStatus {
  placement: 'host';
  /** This computer can run the services (the `openssl` command line is present). */
  installed: boolean;
  /** The services process (proxy, vault, approvals) is up. */
  running: boolean;
  /** The runtimes' settings and the shims are written (`host.enable`). */
  enabled: boolean;
  /** The loopback port the sessions' commands reach the proxy at. */
  port: number;
  /** Connectors whose every write waits for approval. */
  ask: string[];
  /** Where the `claude` and `codex` shims are; the user puts it first on PATH. */
  shimDir: string;
  shimOnPath: boolean;
  /** System roots plus the proxy's CA, which the sessions' tools are told to trust. */
  caBundle: string;
  claude: { file: string; managed: boolean; excludedCommands: string[] };
  codex: { file: string; managed: boolean };
  /** What this computer lacks to run the services (`openssl`), empty when nothing. */
  missing: string[];
  /** Connectors the proxy injects credentials for in host sessions. */
  connectors: string[];
}

/** The services that make cloud sandboxes. */
export type CloudProvider = 'instabox';

/** Where task sandboxes run, as `sandboxes` in settings.yaml says. */
export interface SandboxSettingsInfo {
  /** False: no task can run on this computer yet. */
  on: boolean;
  cloud: CloudProvider | null;
  /** Where task agents run unless their conductor chooses; null: not the same for every role. */
  taskAgents: 'local' | 'remote' | null;
  /** Agents and roles with an entry of their own in the older form, which a change here drops. */
  exceptions: string[];
  /** The older form, saying that agents run in the cloud too; a change here brings them back. */
  agentsInCloud?: boolean;
  providers: CloudProvider[];
}

/** One place this daemon makes task sandboxes in, as `sandboxes` in settings.yaml names them. */
export interface SandboxPlaceStatus {
  place: 'local' | 'remote';
  backend: 'sbx' | CloudProvider;
  /** Tasks run here when neither their agent's or role's entry nor a conductor says otherwise. */
  default: boolean;
  /** Agents and roles whose tasks run here by their own entry. */
  agents: string[];
  /** Why no sandbox can be made here now, with what to do; absent when it is ready. */
  problem?: string;
}

/** Secret-bearing connector input. Values travel only daemon → guest stdin → vault. */
export type ConnectorSecret =
  | { id: TokenConnectorId; token: string }
  | {
      id: 'aws';
      accessKeyId: string;
      secretAccessKey: string;
      sessionToken?: string;
      region: string;
    };

/**
 * A write held by the egress proxy until the user decides (agent `approvals: {x: ask}`).
 * `summary` is the full frozen parameters for a policy write (at most 64 KiB UTF-8), or
 * git refs / a request body preview for a proxy write. It is agent-originated text.
 */
export interface Approval {
  id: string;
  /** `proxy`: a held HTTP write. `policy`: a connector service write (Drive, Notion, Slack, X, Reddit). */
  kind: 'proxy' | 'policy';
  task: string;
  agent: string;
  connector: string;
  operation: string;
  host: string;
  summary: string;
  createdAt: number;
  /** Seconds after `createdAt` when the proxy refuses the write. */
  timeout: number;
  /** Why it is held: a high-risk operation (held for every agent) or the agent's settings. */
  reason: string;
  /** How the task came to exist: the user, a trigger, and the delegation chain. */
  origin: string;
}

/** A schedule or polling trigger of an agent, with when it last and next runs. */
export interface TriggerInfo {
  agentId: string;
  key: string;
  kind: 'schedule' | 'poll';
  spec: string;
  nextRun: number | null;
  lastRun: number | null;
  lastResult: string | null;
}

export interface SkillInfo {
  id: string;
  name: string;
  description: string;
  /** `local`, or the GitHub URL it was fetched from. */
  source: string;
  /** The commit a GitHub skill was fetched at. */
  commit: string | null;
}

/** What adding a skill source did: one skill, or each skill of a collection. */
export interface SkillAddResult {
  added: SkillInfo[];
  /** Skills of a collection that could not be added, with the reason. */
  skipped: string[];
}

export interface BuilderProposal {
  id: string;
  agentId: string;
  /**
   * `create`: a new agent; `replace`: a whole new file for an existing agent; `update`: a
   * settings patch to an existing agent's file (the rest of the file, comments included, stays).
   */
  kind: 'create' | 'replace' | 'update';
  /** Candidate agent YAML and image recipe, exactly as they would be written. */
  agentYaml: string;
  imageYaml: string | null;
  /** Unified diffs against the current files ('' for new files). */
  agentDiff: string;
  imageDiff: string;
  /** Problems that block applying; empty when the proposal is valid. */
  errors: string[];
  /** Worth knowing but not blocking, such as a connector that is not connected yet. */
  warnings: string[];
  /** For `update`: the patch the proposal applies. */
  patch?: AgentPatch;
  /** Digest of the agent's file when the proposal was made; apply refuses when it changed. */
  base?: string;
}

export type Effort = 'low' | 'medium' | 'high' | 'xhigh';

/**
 * The settings the agent settings panel edits; omitted fields stay as they are. An empty
 * description, model or effort removes the key (the template's value or the runtime default).
 */
export interface AgentPatch {
  name?: string;
  description?: string;
  runtime?: RuntimeId;
  model?: string;
  effort?: Effort | '';
  prompt?: { mode?: 'append' | 'replace'; text?: string };
  skills?: string[];
  connectors?: string[];
  /** Replaces this agent's delegation allowlist; [] revokes all delegation. */
  roles?: string[];
  keepFiles?: boolean;
  delegates?: string[];
  /**
   * High-risk operations this agent does without approval, by id (`github-merge`), as in its
   * file. The list replaces the file's; `[]` removes it. Unknown ids are refused.
   */
  highRisk?: { disable: string[] };
  /**
   * Per connector, `ask` holds its writes for approval and `auto` does not. The map replaces
   * the file's; `{}` removes it, so the defaults apply again.
   */
  approvals?: Record<string, 'auto' | 'ask'>;
  /** Replaces the agent's schedules and polls; `[]` removes them. */
  triggers?: TriggerSetting[];
  /**
   * The hosts the agent may reach, replacing the file's list; `null` removes the list, so the
   * agent reaches any public host again.
   */
  egress?: string[] | null;
}

/** A trigger as in the agent file: a cron schedule, or a poll for new items. */
export type TriggerSetting =
  | { schedule: string; text: string }
  | { poll: { type: string } & Record<string, unknown>; text: string; every?: number };

/** An agent's editable settings, as resolved (templates included). */
export interface AgentSettingValues {
  name: string;
  description: string;
  runtime: RuntimeId;
  /** '' for the runtime default. */
  model: string;
  effort: Effort | '';
  prompt: { mode: 'append' | 'replace'; text: string };
  skills: string[];
  connectors: string[];
  /** Delegation allowlist; absent on daemons that cannot edit it through settings. */
  delegates?: string[];
  /** Roles it makes task agents from, and whether its tasks' files are saved; absent on older daemons. */
  roles?: string[];
  keepFiles?: boolean;
  /** High-risk operations this agent does without approval (`highRisk.disable`), by id. */
  highRisk: { disable: string[] };
  /** Per-connector approval modes and triggers; absent on daemons that cannot edit them. */
  approvals?: Record<string, 'auto' | 'ask'>;
  triggers?: TriggerSetting[];
  /** The hosts it may reach; null for any public host. Absent on daemons that cannot edit it. */
  egress?: string[] | null;
}

/** Settings the panel shows but does not edit (they are changed in the agent file). */
export interface FixedSettings {
  execution?: Execution;
  /** The template the agent extends. */
  extends?: string;
  /** Set when the agent's own file takes its prompt from a file: the prompt is read-only. */
  promptFile?: string;
  image: string;
  sandbox: string;
  /** Also retained here for clients predating editable delegation settings. */
  delegates: string[];
  /** One line per trigger. */
  triggers: string[];
  approvals: Record<string, string>;
  /**
   * High-risk operations that do not wait for approval for any agent, by id: `highRisk.disable`
   * in ~/.anchi/settings.yaml, changed in that file.
   */
  highRiskGlobal?: string[];
  /** null: any public host. */
  egress: string[] | null;
  /** Named Google accounts of gmail and drive (`default` when absent). */
  accounts?: Record<string, string>;
}

/** What can be given to agents now. */
export interface Inventory {
  /** Server names saved on the coordinator; targets and credentials never enter a cell. */
  servers?: string[];
  skills: { id: string; name: string; description: string }[];
  /** `connected` is null when the VM could not be asked. */
  connectors: {
    id: string;
    connected: boolean | null;
    /** Gmail and Drive: names of the connected accounts, for an agent's `accounts:`. */
    accounts?: string[];
    /** Agents that run on this machine cannot use it: it needs a remote server. */
    unsupported?: true;
  }[];
  /** Runtimes an agent can run on; `connected` is null when the VM could not be asked. */
  runtimes: { id: RuntimeId; connected: boolean | null; unsupported?: true }[];
  agents: string[];
  /** Ids of the roles; an agent of the same id hides the role. */
  roles?: string[];
  peerAgents?: { id: string; name: string; machine: string; online: boolean }[];
  images: string[];
  /** Ids of the high-risk operations an agent can do without approval (`highRisk.disable`). */
  highRisk: string[];
}

/** An agent's (or a builder proposal's) current settings and what is available. */
export interface AgentSettings {
  agentId: string;
  /** False for the built-in builder, or an agent whose file cannot be edited. */
  editable: boolean;
  reason?: string;
  current: AgentSettingValues;
  /** Fields of `current` whose value comes from the template, not the agent's own file. */
  inherited: (keyof AgentSettingValues)[];
  fixed: FixedSettings;
  inventory: Inventory;
}

/** The change `agents.update` makes (or made) to the agent file. */
export interface AgentUpdate {
  diff: string;
  errors: string[];
  warnings: string[];
  /** Digest of the file the diff was made against; `apply` requires it unchanged. */
  base: string;
  applied: boolean;
}

/** One request the egress proxy saw for a task. Host and path are agent-originated text. */
export interface AuditRow {
  ts: number;
  method: string;
  host: string;
  path: string;
  operation: string;
  /** `inject`, `pass`, `deny`, `held-denied`, `egress-denied`, `pass:streamed`, … */
  decision: string;
  rule: string;
  /** What the cell sent as credential: `placeholder`, `none` or `other`. */
  credential: string;
  reason: string;
}

/** A task's external access, from the egress proxy's audit log. */
export interface TaskAudit {
  taskId: string;
  /** Rows of the task known (in the VM's log or saved by the daemon), and whether only the latest are here. */
  total: number;
  truncated: boolean;
  /** The VM could not be read: only the rows the daemon saved earlier are here. */
  savedOnly?: boolean;
  /** Cells the task ran in, and the last one's registration. */
  cells: number;
  registration: {
    connectors: string[];
    services: string[];
    egress: string[] | null;
    ask: string[];
    /** High-risk entries that did not wait for approval for this agent. */
    highRiskDisabled?: string[];
  } | null;
  requests: number;
  /** Requests whose credentials the proxy injected, by rule. */
  injected: Record<string, number>;
  /** What the cell itself sent as credential, counted. */
  credentialsSent: Record<string, number>;
  hosts: { host: string; requests: number; injected: number; decisions: Record<string, number> }[];
  refused: AuditRow[];
  held: { operation: string; host: string; risk: string | null; outcome: string }[];
  /** Large requests that left without credentials (see the proxy's streaming limit). */
  streamed: number;
  /** Calls to Gmail, Drive, Notion, Slack and X through the bridge. */
  bridge: { service: string; operation: string; calls: number }[];
  /** The credential scan before the cell closed, as noted in the task. */
  scan: string | null;
  /** The latest request rows. */
  rows: AuditRow[];
}

/** The latest quota information a runtime's responses carried, read by the egress proxy. */
/** One agent's external access over a period, across its tasks. */
export interface AgentAccess {
  agent: string;
  tasks: number;
  requests: number;
  /** Requests whose credentials the proxy injected, by rule. */
  injected: Record<string, number>;
  /** Requests where the cell sent a credential of its own (not a placeholder). */
  credentialsOther: number;
  refused: number;
  held: number;
  hosts: number;
  /** Calls to Gmail, Drive, Notion, Slack and X through the bridge. */
  services: number;
}

/** External access of all tasks over a period, from the audit rows the daemon has. */
export interface AccessSummary {
  since: number;
  tasks: number;
  agents: AgentAccess[];
  /** The hosts most requested, with the agents that requested them (agent-originated). */
  hosts: { host: string; requests: number; agents: string[]; decisions: Record<string, number> }[];
  /**
   * Calls to Gmail, Drive, Notion, Slack and X through the bridge, with the Google account the
   * bridge pinned. The services reach their providers themselves, so these hosts are not above.
   */
  services: {
    service: string;
    operation: string;
    account: string | null;
    calls: number;
    agents: string[];
  }[];
  /** Requests where a cell sent a credential of its own, latest first. */
  credentials: (AuditRow & { task: string; agent: string })[];
  /** Refusals and held writes, latest first. */
  refused: (AuditRow & { task: string; agent: string })[];
  /** Some running tasks' rows could not be read from the VM. */
  partial: boolean;
}

/** A usage window of a subscription plan, as the provider reported it. */
export interface QuotaWindow {
  /** `primary` (Codex: 5 hours) or `secondary` (Codex: a week). */
  name: string;
  usedPercent: number | null;
  windowMinutes: number | null;
  /** When the window resets, in ms. */
  resetAt: number | null;
}

/** The latest limits of a runtime's subscription, as the egress proxy last saw them. */
export interface QuotaInfo {
  runtime: string;
  /** When the proxy last saw limits, in ms; 0 for a connected runtime with no data yet. */
  ts: number;
  status: number;
  /** Rate-limit headers of the responses (Claude Code). */
  headers: Record<string, string>;
  /** Codex: the plan and its windows, from the rate-limit message of the model stream. */
  plan?: string | null;
  limited?: boolean;
  windows?: QuotaWindow[];
}

export type UsageGroup = 'agent' | 'runtime' | 'model' | 'day';

/** Token totals of one group. Input follows the runtime: Codex's includes cached input. */
export interface UsageRow {
  key: string;
  turns: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  /** As the runtime estimates it (Claude Code); notional on a subscription. */
  costUsd: number;
}

/** What deleting an agent deletes and changes, for the confirmation dialog. */
export interface AgentDeletionPreview {
  agentId: string;
  /** Whether the agent file exists (false: only leftovers remain). */
  exists: boolean;
  /** The agent's tasks, and tasks of other agents in their delegation trees. */
  tasks: number;
  delegated: number;
  /** Running or queued among them; cancelled first. */
  running: number;
  /** Agents whose own file lists it among `delegates`; it is removed from them. */
  delegatedBy: string[];
  /** Templates in ~/.anchi/templates whose `delegates` list it; it is removed from them too. */
  delegatedByTemplates: string[];
  triggers: number;
}

export interface AgentDeletion {
  agentId: string;
  deletedTasks: number;
  editedAgents: string[];
  editedTemplates: string[];
  /** What the VM removed; null when it could not be reached (run the deletion again). */
  vm: { home: boolean; skills: boolean; policy: string[] } | null;
  warnings: string[];
}

/** What updating a GitHub skill to the latest commit of its ref would change. */
export interface SkillUpdate {
  id: string;
  url: string;
  current: string | null;
  latest: string;
  upToDate: boolean;
  added: string[];
  changed: string[];
  removed: string[];
}

export interface DaemonStatus {
  pid: number;
  home: string;
  startedAt: number;
  clients: number;
  cells: number;
  /** This daemon's Anchi version. Optional for clients connected to an older daemon. */
  version?: string;
  /**
   * `release`: an installer-managed copy that `anchi update` replaces; `source`: a checkout
   * (scripts/anchi, scripts/remote.sh). Optional for clients connected to an older daemon.
   */
  install?: 'release' | 'source';
  /** Sandboxes of deleted tasks not removed yet; the daemon keeps trying. */
  sandboxesLeft?: string[];
}

/** A role, shipped or from `~/.anchi/roles`; `error` when it cannot be used as it is. */
export interface RoleInfo {
  id: string;
  description: string;
  runtimes: string[];
  /** The most access by connector: read, comment, ask or write. */
  access: Record<string, string>;
  /** Repositories with rules of their own. */
  repositories: string[];
  differentRuntimeFrom?: string;
  /** The user's file; a role as shipped has none. */
  file?: string;
  error?: string;
}

/** What the settings page changes in a role; each field is replaced as a whole. */
export interface RolePatch {
  description?: string;
  /** The first is the default. */
  runtimes?: RuntimeId[];
  models?: Partial<Record<RuntimeId, string>>;
  access?: Record<string, 'read' | 'comment' | 'ask' | 'write'>;
  prompt?: string;
}

/** A role's settings; those outside `current` are changed in its file. */
export interface RoleSettings {
  id: string;
  current: Required<RolePatch>;
  file?: string;
  /** The file the instructions come from; `promptEditable` when it is in the roles folder. */
  promptFile?: string;
  promptEditable?: boolean;
  rules: { repos: string[]; text: string }[];
  skills: string[];
  keepFiles: boolean;
  differentRuntimeFrom?: string;
}

/** The change `roles.update` makes (or made), as `AgentUpdate`; `base` covers the prompt's file. */
export type RoleUpdate = AgentUpdate;

/** A workflow file in `~/.anchi/workflows`; `error` when it cannot be used as it is. */
export interface WorkflowInfo {
  id: string;
  description: string;
  input: { name: string; required: boolean }[];
  error?: string;
}

/** One run of a workflow. `needs-you`: it stopped and says why; `workflows.resume` goes on. */
export interface WorkflowRun {
  id: string;
  workflow: string;
  status: 'running' | 'needs-you' | 'completed' | 'failed' | 'cancelled';
  /** The step it is at, or was at last. */
  state: string | null;
  /** May quote an agent: sanitize for display. */
  reason: string | null;
  vars: Record<string, unknown>;
  /** The steps so far, oldest first; `task` is null for a check Anchi makes itself. */
  steps: { state: string; task: string | null; startedAt: number }[];
  createdAt: number;
  updatedAt: number;
}

/** Request methods: name → [params, result]. */
export interface Methods {
  /** Internal execution RPCs. Available on the owner socket, never exposed to a task cell. */
  /** Owner-only peer enrollment; peer transport never exposes these methods. */
  'peers.configure': [PeerNetworkConfig, PeerRecord];
  'peers.identity': [Record<string, never>, PeerRecord];
  'peers.directory': [Record<string, never>, PeerDirectory];
  'peers.admit': [{ record: PeerRecord }, null];
  'peers.remove': [{ node: string }, null];
  'team.describe': [{ agent: string }, TeamDescription];
  'team.run': [TeamRun, null];
  'team.poll': [TeamKey & { afterSeq: number }, TeamSnapshot];
  'team.reply': [TeamReply, null];
  'team.cancel': [TeamKey & { turn: number }, null];
  'team.approve': [TeamKey & { id: string; allow: boolean }, null];
  /** Creates a reviewable, create-only proposal for a member on a saved execution node. */
  'team.preview': [{ agentId: string; execution: Execution }, BuilderProposal];
  'team.nodes': [Record<string, never>, { name: string; target: string }[]];
  'daemon.status': [Record<string, never>, DaemonStatus];
  'daemon.shutdown': [Record<string, never>, null];
  'agents.list': [Record<string, never>, AgentSummary[]];
  /** Local starter with no connector; egress and maxTasks at their defaults (any public host, 3). Confirm via builder.apply. */
  'agents.createPreview': [
    { agentId: string; runtime: RuntimeId; roles?: string[] },
    BuilderProposal,
  ];
  'agents.reload': [Record<string, never>, AgentSummary[]];
  /** Current settings and what is available, for an agent or a pending builder proposal. */
  'agents.settings': [{ agentId: string } | { proposalId: string }, AgentSettings];
  /**
   * Applies a settings patch to the agent file, keeping its comments. Without `apply` it only
   * returns the diff; with it, `base` must match the diff the user reviewed.
   */
  /** Adds one exact host to an agent's egress list (confirmed by the user in a dialog). */
  'agents.allowHost': [{ agentId: string; host: string }, { egress: string[] }];
  'agents.update': [
    { agentId: string; patch: AgentPatch; apply?: boolean; base?: string },
    AgentUpdate,
  ];
  /** Creates a task and queues its first turn. */
  'tasks.create': [{ agentId: string; text: string }, TaskRow];
  'tasks.list': [{ agentId?: string; limit?: number }, TaskRow[]];
  'tasks.search': [TaskQuery, TaskRow[]];
  /** The task's delegation tree, root first, in creation order. */
  'tasks.tree': [{ taskId: string }, TaskRow[]];
  /** Null where tasks do not run in sandboxes of their own (a server with cells, another machine). */
  'tasks.sandbox': [{ taskId: string }, TaskSandbox | null];
  /** Deletes a finished task, its delegated tasks and their events. */
  /** `sandboxesLeft`: sandboxes of deleted tasks not removed yet; the daemon keeps trying. */
  'tasks.delete': [{ taskId: string }, { deleted: number; sandboxesLeft?: string[] }];
  'tasks.get': [{ taskId: string }, TaskRow];
  /** Follow-up turn in the same task (and cell, while it is alive). */
  'tasks.send': [{ taskId: string; text: string }, TaskRow];
  /**
   * Runs a failed or cancelled task again: a follow-up that continues its session (keeping its
   * work), or with `fresh` a new task with the original request. Returns the task that runs.
   */
  'tasks.retry': [{ taskId: string; fresh?: boolean }, TaskRow];
  'tasks.cancel': [{ taskId: string }, null];
  /** The task's external access, from the egress audit log in the VM. */
  'tasks.audit': [{ taskId: string }, TaskAudit];
  /**
   * One page of the task's stored events after `afterSeq`, oldest first. A page is bounded in
   * events and bytes so it always fits a client frame, whatever the transcript's size: page
   * with the last seq as `afterSeq` until a call returns an empty page.
   */
  'tasks.events': [{ taskId: string; afterSeq?: number; limit?: number }, StoredEvent[]];
  /**
   * Credential-invariant scan of the task's live cell (before its idle timeout destroys it):
   * process environments, command lines and files, compared against the vault's real values.
   */
  'tasks.scan': [{ taskId: string }, { clean: boolean; findings: unknown[]; files: number }];
  /** Waits until the task's current turn ends (CLI). */
  'tasks.wait': [{ taskId: string }, TaskRow];
  /** The roles conductors make task agents from. */
  'roles.list': [Record<string, never>, RoleInfo[]];
  'roles.get': [{ roleId: string }, RoleSettings];
  /** Without `apply`, only the diff and what is wrong with it. */
  'roles.update': [
    { roleId: string; patch: RolePatch; apply?: boolean; base?: string },
    RoleUpdate,
  ];
  /** A new role, with a file of its own; as `roles.update`, only checked without `apply`. */
  'roles.create': [
    { roleId: string; patch: RolePatch; apply?: boolean; base?: string },
    RoleUpdate,
  ];
  'workflows.list': [Record<string, never>, WorkflowInfo[]];
  /** Starts a run; each step's task gets the access its step names, not its agent's. */
  'workflows.start': [{ workflow: string; input?: Record<string, string> }, WorkflowRun];
  'workflows.runs': [{ limit?: number }, WorkflowRun[]];
  'workflows.get': [{ runId: string }, WorkflowRun];
  /** Ends a run and cancels the task it waits for. */
  'workflows.cancel': [{ runId: string }, WorkflowRun];
  /** Runs the last step of a stopped run again, or the step `state`, adding `note` to its task. */
  'workflows.resume': [{ runId: string; state?: string; note?: string }, WorkflowRun];
  'setup.status': [Record<string, never>, SetupStatus];
  /** Prepare the guest, vault and one runtime, then import available host logins. Never starts a task. */
  'setup.prepare': [{ runtime: RuntimeId; confirm: true }, SetupStatus];
  /** Imports the host Codex login into the vault; the caller has the user's consent. */
  'setup.importCodex': [Record<string, never>, RuntimeAccountStatus];
  /**
   * Starts a ChatGPT sign-in for Codex that needs no terminal: the daemon runs its pinned Codex
   * CLI with a login home of its own and returns the page and one-time code for the user to
   * enter in any browser. `codexSignIn` reports the end; the access token is then imported as
   * with `setup.importCodex`, and the daemon keeps it refreshed. A new call replaces a pending one.
   */
  'setup.codexSignIn': [Record<string, never>, { verificationUrl: string; userCode: string }];
  /** Ends a pending `setup.codexSignIn`; nothing happens when none is pending. */
  'setup.codexSignInCancel': [Record<string, never>, { ok: true }];
  /**
   * Signs in to Claude without a terminal: the daemon runs its pinned Claude Code as
   * `claude setup-token` in a pseudo-terminal and returns the page to open. On the daemon's own
   * computer the page finishes by itself (`codeRequired: false`); for a daemon elsewhere (a remote
   * server) the page shows a code to send with `setup.claudeSignInCode`. `claudeSignIn` reports
   * the end; the one-year subscription token goes to the vault, which must be unlocked first.
   */
  'setup.claudeSignIn': [Record<string, never>, { url: string; codeRequired: boolean }];
  /** The code Claude's sign-in page showed, for the pending `setup.claudeSignIn`. */
  'setup.claudeSignInCode': [{ code: string }, { ok: true }];
  /** Ends a pending `setup.claudeSignIn`; nothing happens when none is pending. */
  'setup.claudeSignInCancel': [Record<string, never>, { ok: true }];
  /** Stores a `claude setup-token` token or an Anthropic API key in the vault. */
  'setup.importClaude': [{ token: string }, ClaudeAccountStatus];
  /** Stores Hermes's OpenAI-compatible endpoint (base URL, API key, default model) in the vault. */
  'setup.importHermes': [{ baseUrl: string; apiKey: string; model: string }, HermesAccountStatus];
  /** Runs a setup step; the caller has the user's consent. Progress arrives as `setup`. */
  'setup.run': [{ action: SetupAction }, SetupStatus];
  /** The host placement (`placement: host` daemons only; others refuse all three). */
  'host.status': [Record<string, never>, HostStatus];
  /** Asks each place whether it can make sandboxes now. Empty: none here, or this is a server. */
  'sandboxes.status': [Record<string, never>, SandboxPlaceStatus[]];
  'sandboxes.settings': [Record<string, never>, SandboxSettingsInfo];
  /** Writes `sandboxes` in settings.yaml; it holds for the sandboxes made from then on. */
  'sandboxes.update': [
    { cloud: CloudProvider | null; taskAgents: 'local' | 'remote' },
    SandboxSettingsInfo,
  ];
  /**
   * Writes the sandbox and trust settings of Claude Code and Codex and the shims, after the
   * user confirmed in a dialog; refuses settings Anchi did not write. Needs the proxy running.
   */
  'host.enable': [Record<string, never>, HostStatus];
  /** Restores the settings Anchi changed and removes the shims. */
  'host.disable': [Record<string, never>, HostStatus];
  'connectors.set': [ConnectorSecret, ConnectorStatus];
  /** Imports the token of the host GitHub CLI (`gh auth token`); the caller has consent. */
  'connectors.importGh': [Record<string, never>, ConnectorStatus];
  /**
   * Connects AWS through a host profile (SSO or any credential process): the daemon exports
   * its temporary credentials with the host AWS CLI and imports them again before they expire.
   */
  'connectors.awsProfile': [{ profile: string }, ConnectorStatus];
  'connectors.remove': [{ id: ConnectorId }, ConnectorStatus];
  /** Builder output for an agent, validated; nothing is written. */
  'builder.proposal': [{ proposalId: string }, BuilderProposal];
  /** Writes a proposal after the user confirmed it in a modal. */
  'builder.apply': [{ proposalId: string }, AgentSummary[]];
  'builder.discard': [{ proposalId: string }, null];
  /** What deleting the agent would delete; changes nothing. */
  'agents.deletePreview': [{ agentId: string }, AgentDeletionPreview];
  /**
   * Deletes the agent: its file, its tasks (cancelled first) with what they delegated, its
   * trigger state, its entry in other agents' delegates, and its home, skills and policy rules
   * in the guest. `confirm` is the id the user typed.
   */
  'agents.delete': [{ agentId: string; confirm: string }, AgentDeletion];
  /** The proposal with a settings patch applied (checked again); replaces the old one. */
  'builder.revise': [{ proposalId: string; patch: AgentPatch }, BuilderProposal];
  'approvals.list': [Record<string, never>, Approval[]];
  'triggers.list': [Record<string, never>, TriggerInfo[]];
  'skills.list': [Record<string, never>, SkillInfo[]];
  /** Token totals since `since` (ms, default 30 days ago), grouped. */
  'usage.summary': [{ since?: number; by?: UsageGroup }, UsageRow[]];
  /** What the runtimes' responses last said about subscription limits (empty until seen). */
  'usage.quota': [Record<string, never>, QuotaInfo[]];
  'access.summary': [{ since?: number }, AccessSummary];
  'services.setToken': [{ id: ServiceConnectorId; token: string }, null];
  /** Gmail and Drive: one account (`default` when omitted). */
  'services.disconnect': [{ id: ServiceConnectorId; account?: string }, null];
  /**
   * A service's write mode for every agent; an agent's `approvals: {<id>: ask}` still holds its
   * writes. X and Reddit default to `ask` (an agent's `auto` overrides it for that agent); their
   * `auto` lets agents publish under the user's account without approval.
   */
  'services.setMode': [{ id: ServiceConnectorId; mode: 'auto' | 'ask' }, null];
  /** The Google Cloud Desktop OAuth client JSON (its text), for Gmail and Drive. */
  'services.googleClient': [{ json: string }, null];
  /** X native app Client ID. Refuses replacement while connected or revocation is pending. */
  'services.xClient': [{ clientId: string }, null];
  /** X PKCE sign-in, fixed loopback callback; access and refresh tokens stay in the VM. */
  'services.xLogin': [Record<string, never>, { url: string }];
  /** Reddit installed public client; refuses replacement until disconnected. */
  'services.redditClient': [{ clientId: string; developerUsername: string }, null];
  /** Reddit code sign-in with fixed loopback callback; tokens stay in the VM. */
  'services.redditLogin': [Record<string, never>, { url: string }];
  /** Starts Google sign-in; returns the URL (also opened in the browser). Ends with `oauth`. */
  'services.googleLogin': [{ id: ServiceConnectorId; account?: string }, { url: string }];
  /**
   * Removes the imported Google client, so the built-in one applies (when Anchi ships one).
   * Refused while any Google account is connected (DISCONNECT_BEFORE_REPLACING_CLIENT).
   */
  'services.removeGoogleClient': [Record<string, never>, null];
  /**
   * Adds a skill from a local directory or a GitHub URL (pinned to its commit); a directory
   * without a SKILL.md is a collection, and each skill in it is added.
   */
  'skills.add': [{ source: string; id?: string }, SkillAddResult];
  'skills.remove': [{ id: string }, null];
  /** Compares a GitHub skill with the latest commit of its ref; changes nothing. */
  'skills.checkUpdate': [{ id: string }, SkillUpdate];
  /** Replaces a GitHub skill with its content at `commit`, the one the user reviewed. */
  'skills.update': [{ id: string; commit: string }, SkillInfo];
  /** The caller showed the approval (full-screen dialog or the Approvals view) and the user decided. */
  'approvals.decide': [{ id: string; allow: boolean }, null];
}

/** Daemon → client notifications. */
export interface Notifications {
  event: { taskId: string; agentId: string; seq?: number; event: RuntimeEvent };
  tasks: { task: TaskRow };
  /** A workflow run started, moved on or ended. */
  workflow: { run: WorkflowRun };
  agents: { agents: AgentSummary[] };
  proposal: { proposal: BuilderProposal };
  /** One line of a running setup step's output (host command output; sanitize for display). */
  setup: { action: SetupAction; line: string };
  /**
   * A `setup.codexSignIn` ended: `done` once Codex has the login (`imported` when the vault took
   * the access token now; otherwise it is imported once the vault is ready), else `failed`.
   */
  codexSignIn: { state: 'done' | 'failed'; imported?: boolean; message?: string };
  /** A `setup.claudeSignIn` ended: `done` once the vault has the token, else `failed`. */
  claudeSignIn: { state: 'done' | 'failed'; message?: string };
  /** A Google, X or Reddit sign-in finished. */
  oauth: { id: ServiceConnectorId; account?: string; ok: boolean; error?: string };
  /** Tasks were deleted; clients reload their task list. */
  tasksDeleted: Record<string, never>;
  /** The pending approvals, whenever they change. */
  approvals: { approvals: Approval[] };
}

export type MethodName = keyof Methods;
export type Params<M extends MethodName> = Methods[M][0];
export type Result<M extends MethodName> = Methods[M][1];
