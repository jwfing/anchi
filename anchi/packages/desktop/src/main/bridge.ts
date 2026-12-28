import { peerNetworkConfigSchema, peerRecordSchema, peerNodeSchema } from '@anchi/protocol';
import { autoPublishWarning } from '@anchi/core/publish';
import {
  addedAccess,
  agentLayerSchema,
  idSchema,
  parseYamlAs,
  rolePatchSchema,
  sanitizeLine,
  type StepAccess,
} from '@anchi/core';
import type {
  HostStatus,
  AgentPatch,
  AgentDeletionPreview,
  AgentSettings,
  AgentSummary,
  BuilderProposal,
  MethodName,
  Notifications,
  PeerDirectory,
  RoleInfo,
  RolePatch,
  RoleSettings,
  RuntimeId,
  ServiceConnectorId,
  SetupStatus,
  TaskRow,
} from '@anchi/protocol';

/**
 * The daemon methods the window may call. The renderer draws agent text, so it is treated as
 * the most exposed part of the app: destructive actions require a native confirmation here.
 * Deleting a task is one of them: the window names an id, and the dialog shows what the daemon
 * says that id is.
 */
export const DESKTOP_METHODS: ReadonlySet<MethodName> = new Set<MethodName>([
  'daemon.status',
  'peers.configure',
  'peers.identity',
  'peers.directory',
  'peers.admit',
  'peers.remove',
  'agents.list',
  'agents.settings',
  'agents.createPreview',
  'roles.list',
  'roles.get',
  'roles.update',
  'roles.create',
  'team.nodes',
  'team.preview',
  'agents.update',
  'agents.allowHost',
  'agents.deletePreview',
  'agents.delete',
  'tasks.create',
  'tasks.list',
  'tasks.search',
  'tasks.tree',
  'tasks.sandbox',
  'tasks.get',
  'tasks.delete',
  'tasks.send',
  'tasks.retry',
  'tasks.cancel',
  'tasks.audit',
  'tasks.events',
  'setup.status',
  'setup.importCodex',
  'setup.codexSignIn',
  'setup.codexSignInCancel',
  'setup.claudeSignIn',
  'setup.claudeSignInCode',
  'setup.claudeSignInCancel',
  'setup.importClaude',
  'setup.importHermes',
  'setup.prepare',
  'host.status',
  'sandboxes.status',
  'host.enable',
  'host.disable',
  'connectors.set',
  'connectors.importGh',
  'connectors.awsProfile',
  'connectors.remove',
  'builder.proposal',
  'builder.apply',
  'builder.discard',
  'approvals.list',
  'approvals.decide',
  'triggers.list',
  'skills.list',
  'skills.add',
  'skills.checkUpdate',
  'skills.update',
  'skills.remove',
  'usage.summary',
  'access.summary',
  'usage.quota',
  'services.setMode',
  'services.setToken',
  'services.disconnect',
  'services.xClient',
  'services.redditClient',
  'services.googleLogin',
  'services.xLogin',
  'services.redditLogin',
]);

export const NOTIFICATIONS: readonly (keyof Notifications)[] = [
  'event',
  'tasks',
  'agents',
  'proposal',
  'oauth',
  'codexSignIn',
  'claudeSignIn',
  'tasksDeleted',
  'approvals',
  'setup',
];

/** Checks a call from the window: an allowed method with a plain-object parameter. */
export function checkCall(
  method: unknown,
  params: unknown,
): { method: MethodName; params: object } {
  if (typeof method !== 'string' || !DESKTOP_METHODS.has(method as MethodName)) {
    throw new Error(`the desktop app does not call ${String(method).slice(0, 60)}`);
  }
  if (params === undefined || params === null) params = {};
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw new Error(`${method}: parameters must be an object`);
  }
  PARAMS[method as MethodName]?.(params);
  return { method: method as MethodName, params };
}

/** A GitHub address, the only skill source the window may name; folders come from a picker. */
export function githubSource(source: unknown): boolean {
  if (typeof source !== 'string' || source.length > 500) return false;
  try {
    const url = new URL(source);
    return url.protocol === 'https:' && url.hostname === 'github.com' && !url.username;
  } catch {
    return false;
  }
}

/** Parameters the window may not choose, by method. */
const PARAMS: Partial<Record<MethodName, (params: object) => void>> = {
  'peers.configure': (p) => {
    peerNetworkConfigSchema.parse(p);
  },
  'peers.admit': (p) => {
    peerRecordSchema.parse((p as { record?: unknown }).record);
  },
  'peers.remove': (p) => {
    peerNodeSchema.parse((p as { node?: unknown }).node);
  },
  'connectors.awsProfile': (p) => {
    const profile = (p as { profile?: unknown }).profile;
    if (typeof profile !== 'string' || !/^[A-Za-z0-9_.@-]{1,64}$/.test(profile)) {
      throw new Error('enter the name of an AWS profile');
    }
  },
  'agents.allowHost': (p) => {
    const { agentId, host } = p as { agentId?: unknown; host?: unknown };
    idSchema.parse(agentId);
    // One host name; the daemon checks it again and refuses wildcards.
    if (typeof host !== 'string' || !/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i.test(host.trim())) {
      throw new Error('give one host name, such as registry.npmjs.org');
    }
  },
  'roles.get': (p) => {
    idSchema.parse((p as { roleId?: unknown }).roleId);
  },
  // The dialog compares the patch: only one that parses gets that far.
  'roles.update': roleParams,
  'roles.create': roleParams,
  'tasks.delete': (p) => {
    const id = (p as { taskId?: unknown }).taskId;
    if (typeof id !== 'string' || !id || id.length > 80) throw new Error('choose a task');
  },
  'agents.deletePreview': (p) => deletionParams(p, false),
  'agents.delete': (p) => deletionParams(p, true),
  'skills.add': (p) => {
    if (!githubSource((p as { source?: unknown }).source)) {
      throw new Error('skills.add: the window adds skills from https://github.com/ addresses');
    }
  },
  'services.disconnect': (p) => {
    const { id, account } = p as { id?: unknown; account?: unknown };
    if (typeof id !== 'string' || !Object.hasOwn(SERVICES, id)) {
      throw new Error('services.disconnect: unknown service');
    }
    if (account !== undefined && (typeof account !== 'string' || !ACCOUNT.test(account))) {
      throw new Error('services.disconnect: invalid account name');
    }
  },
};

function roleParams(p: object): void {
  const { roleId, patch } = p as { roleId?: unknown; patch?: unknown };
  idSchema.parse(roleId);
  rolePatchSchema.parse(patch);
}

function deletionParams(params: object, apply: boolean): void {
  const p = params as { agentId?: unknown; confirm?: unknown };
  const id = idSchema.safeParse(p.agentId);
  if (!id.success || id.data === 'builder') throw new Error('choose an agent that can be deleted');
  const keys = apply ? ['agentId', 'confirm'] : ['agentId'];
  if (Object.keys(params).some((key) => !keys.includes(key)))
    throw new Error('invalid deletion parameters');
  if (apply && p.confirm !== id.data)
    throw new Error('type the exact agent id to confirm deletion');
}

const ACCOUNT = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Each service's name and what disconnecting does at the provider, for the dialog. */
const SERVICES: Record<ServiceConnectorId, { name: string; remote: string }> = {
  gmail: { name: 'Gmail', remote: 'revokes it at Google' },
  drive: { name: 'Google Drive', remote: 'revokes it at Google' },
  notion: {
    name: 'Notion',
    remote: 'cannot revoke it at Notion: remove the connection in Notion yourself',
  },
  slack: { name: 'Slack', remote: 'revokes it at Slack' },
  x: { name: 'X', remote: 'revokes it at X' },
  reddit: { name: 'Reddit', remote: 'revokes it at Reddit' },
};

/** Links from agent text open in the browser only as plain web pages. */
export function externalUrl(url: unknown): string | undefined {
  if (typeof url !== 'string' || url.length > 2048) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

/** A question the main process asks in a native dialog, where the renderer cannot answer it. */
export interface Confirmation {
  message: string;
  detail: string;
  button: string;
}

export type Read = (method: MethodName, params: object) => Promise<unknown>;

/** What an agent-file patch adds to the agent's reach: connectors, delegation, exemptions. */
export function widening(current: AgentSettings['current'], patch: AgentPatch): string[] {
  const out: string[] = [];
  for (const id of patch.connectors ?? []) {
    if (!current.connectors.includes(id)) out.push(`connector ${id}`);
  }
  for (const id of patch.delegates ?? []) {
    if (!current.delegates?.includes(id)) out.push(`delegate tasks to @${id}`);
  }
  for (const id of patch.roles ?? []) {
    if (!current.roles?.includes(id))
      out.push(`make task agents from the role ${sanitizeLine(id).slice(0, 40)}, with its access`);
  }
  for (const id of patch.highRisk?.disable ?? []) {
    if (!current.highRisk?.disable.includes(id)) out.push(`${id} without asking you`);
  }
  // Writes that stop waiting for approval: `ask` dropped, or `auto` set where it was not.
  if (patch.approvals) {
    const before = current.approvals ?? {};
    for (const id of new Set([...Object.keys(before), ...Object.keys(patch.approvals)])) {
      const [was, now] = [before[id], patch.approvals[id]];
      if ((was === 'ask' && now !== 'ask') || (now === 'auto' && was !== 'auto')) {
        out.push(`write through ${sanitizeLine(id).slice(0, 40)} without asking you`);
      }
    }
  }
  // More to reach: every public host again, or a host the list did not have.
  if (patch.egress === null && current.egress) out.push('reach any public website');
  if (patch.egress && current.egress) {
    const before = current.egress;
    for (const host of patch.egress) {
      if (!before.includes(host)) out.push(`reach ${sanitizeLine(String(host)).slice(0, 80)}`);
    }
  }
  // A new trigger starts tasks when nobody is looking, often on content nobody has read.
  const known = (current.triggers ?? []).map((t) => JSON.stringify(t));
  for (const t of patch.triggers ?? []) {
    if (known.includes(JSON.stringify(t))) continue;
    out.push(
      'schedule' in t
        ? `start tasks by itself on the schedule ${sanitizeLine(String(t.schedule)).slice(0, 60)}`
        : `start tasks by itself for new ${sanitizeLine(String(t.poll?.type)).slice(0, 40)} items`,
    );
  }
  return out;
}

/**
 * The confirmation a call needs before it reaches the daemon, if any. The renderer draws agent
 * text and could be made to send any allowed call, so a call that widens what agents reach is
 * confirmed here.
 */
export async function confirmation(
  call: { method: MethodName; params: object },
  read: Read,
): Promise<Confirmation | undefined> {
  if (call.method === 'peers.configure') {
    const p = peerNetworkConfigSchema.parse(call.params);
    return {
      message: 'Enable peer networking on this machine?',
      detail: `Listen on ${p.listen}:${p.port} and advertise ${p.address}. Only enrolled machines with pinned identities can connect. Use an address reachable by every team machine.`,
      button: 'Configure networking',
    };
  }
  if (call.method === 'peers.admit') {
    const p = peerRecordSchema.parse((call.params as { record: unknown }).record);
    return {
      message: `Trust ${sanitizeLine(p.label)} as a team machine?`,
      detail: `Node ${p.node} at ${p.address}. This grants its daemon authority to assign work, relay approvals for its tasks, and introduce or revoke team machines. Only enroll machines you own and trust. Agent delegation still needs an explicit grant.`,
      button: 'Join team',
    };
  }
  if (call.method === 'peers.remove')
    return {
      message: 'Revoke this machine from the team?',
      detail: `Node ${(call.params as { node: string }).node}. Revocation spreads to reachable members; disconnected members learn it when they reconnect. Running work on the removed machine is not cancelled. This identity cannot rejoin.`,
      button: 'Revoke machine',
    };
  if (call.method === 'builder.apply') {
    const proposal = (await read('builder.proposal', call.params)) as BuilderProposal;
    const {
      execution,
      delegates = [],
      roles = [],
    } = parseYamlAs(proposal.agentYaml, agentLayerSchema);
    let delegation = '';
    const now =
      proposal.kind === 'create' || !(delegates.length || roles.length)
        ? undefined
        : ((await read('agents.settings', { agentId: proposal.agentId })) as AgentSettings);
    if (delegates.length) {
      const before = now?.fixed.delegates ?? [];
      const added = delegates.filter((id) => !before.includes(id));
      if (added.length)
        delegation = `Allow @${proposal.agentId} to delegate tasks to ${added.map((id) => `@${id}`).join(', ')}. Recipients keep their own access and approval rules.`;
    }
    const newRoles = roles.filter((id) => !now?.current?.roles?.includes(id));
    if (newRoles.length) {
      const known = (await read('roles.list', {}).catch(() => [])) as RoleInfo[];
      const reach = newRoles.map((id) => {
        const role = known.find((r) => r.id === id);
        const access = Object.entries(role?.access ?? {}).map(([c, level]) => `${c}: ${level}`);
        return `• ${id}${access.length ? ` (${sanitizeLine(access.join(', '))})` : ''}`;
      });
      delegation += `${delegation ? '\n\n' : ''}Allow @${proposal.agentId} to make task agents from these roles, with up to each role's access:\n\n${reach.join('\n')}`;
    }
    if (!execution)
      return delegation
        ? {
            message: `Grant delegation to @${proposal.agentId}?`,
            detail: delegation,
            button: 'Grant delegation',
          }
        : undefined;
    return {
      message: `Run @${proposal.agentId} on ${execution.server}?`,
      detail: `This member uses @${execution.agent} on ${execution.server}, including that profile's runtime, connectors and security policy. Its credentials stay on that node. Tasks and approval content are returned to this team.${delegation ? `\n\n${delegation}` : ''}`,
      button: 'Use execution node',
    };
  }
  if (call.method === 'agents.update') {
    const p = call.params as { agentId?: unknown; patch?: AgentPatch; apply?: unknown };
    if (p.apply !== true || typeof p.agentId !== 'string' || !p.patch) return undefined;
    const settings = (await read('agents.settings', { agentId: p.agentId })) as AgentSettings;
    const added = widening(settings.current, p.patch);
    if (!added.length) return undefined;
    return {
      message: `Give @${p.agentId} more access?`,
      detail: `It will be able to use or do:\n\n${added.map((a) => `• ${a}`).join('\n')}`,
      button: 'Give access',
    };
  }
  if (call.method === 'roles.update') {
    const p = call.params as { roleId: string; patch?: RolePatch; apply?: unknown };
    if (p.apply !== true || !p.patch?.access) return undefined;
    const { current } = (await read('roles.get', { roleId: p.roleId })) as RoleSettings;
    const added = addedAccess(current.access as StepAccess, p.patch.access as StepAccess);
    if (!added.length) return undefined;
    return {
      message: `Give task agents of the role ${p.roleId} more access?`,
      detail: `Every conductor that uses this role can then give its task agents:\n\n${added.map((a) => `• ${sanitizeLine(a).slice(0, 80)}`).join('\n')}`,
      button: 'Give access',
    };
  }
  if (call.method === 'roles.create') {
    const p = call.params as { roleId: string; patch: RolePatch; apply?: unknown };
    const access = addedAccess({}, (p.patch.access ?? {}) as StepAccess);
    if (p.apply !== true || !access.length) return undefined;
    return {
      message: `Make the role ${p.roleId}?`,
      detail: `Agents you give this role to can then make task agents with up to:\n\n${access.map((a) => `• ${sanitizeLine(a).slice(0, 80)}`).join('\n')}`,
      button: 'Make the role',
    };
  }
  if (call.method === 'services.setMode') {
    const p = call.params as { id?: unknown; mode?: unknown };
    if (p.mode !== 'auto' || (p.id !== 'x' && p.id !== 'reddit')) return undefined;
    return {
      message: `Let agents post to ${p.id === 'x' ? 'X' : 'Reddit'} without asking?`,
      detail: autoPublishWarning(p.id),
      button: 'Post without asking',
    };
  }
  if (call.method === 'services.disconnect') {
    // Checked by PARAMS before this runs.
    const p = call.params as { id: ServiceConnectorId; account?: string };
    const { name, remote } = SERVICES[p.id];
    const which = p.account ? ` account ${p.account}` : '';
    return {
      message: `Disconnect ${name}${which}?`,
      detail: `Anchi removes the ${name}${which} credential from the vault on the server and ${remote}. Agents that use ${name} lose access until you connect it again.`,
      button: 'Disconnect',
    };
  }
  if (call.method === 'setup.prepare') {
    const runtime = String((call.params as { runtime?: unknown }).runtime ?? '');
    const s = (await read('setup.status', {}).catch(() => undefined)) as SetupStatus | undefined;
    if (
      s?.vm === 'running' &&
      s.installed &&
      !s.guestOutdated &&
      !s.vaultUnlocked &&
      s.vaultKeyPresent !== false &&
      s.preparedRuntimes?.includes(runtime as RuntimeId)
    ) {
      return {
        message: 'Unlock the vault?',
        detail:
          'Anchi unlocks the vault on the server with its vault key (~/.config/anchi/vault.key there). The credentials you stored become usable by its services again. Nothing is installed.',
        button: 'Unlock',
      };
    }
    if (s?.placement === 'host')
      return {
        message: 'Start Anchi’s services on this computer?',
        detail:
          'This starts the services that guard your agents’ network access and unlocks the vault with its key (~/.config/anchi/vault.key), which is made now if there is none.\n\n' +
          'The vault key is the only way to read the credentials you store. Back it up once it exists.',
        button: 'Start',
      };
    return {
      message: 'Prepare the Anchi environment?',
      detail:
        `This installs Anchi's services on the server and the ${runtime} runtime image, then unlocks the vault. The first install takes several minutes.\n\n` +
        'The vault key (~/.config/anchi/vault.key on the server) is the only way to read the credentials you store. Back it up once it exists.',
      button: 'Prepare',
    };
  }
  if (call.method === 'agents.allowHost') {
    const { agentId, host } = call.params as { agentId: string; host: string };
    return {
      message: `Let @${agentId} reach ${host.trim().toLowerCase()}?`,
      detail: `The host is added to the websites @${agentId} may reach. Its tasks can then send it anything they hold. Only add a host you trust.`,
      button: 'Allow this host',
    };
  }
  if (call.method === 'host.enable') {
    // What is written and where comes from the daemon, never from the window.
    const status = (await read('host.status', {})) as HostStatus;
    return {
      message: 'Write Anchi’s sandbox settings into Claude Code and Codex on this computer?',
      detail:
        `Anchi edits ${status.claude.file} and ${status.codex.file} (undo: Disable), and puts claude and codex shims in ${status.shimDir}. ` +
        `Sessions then reach the network through Anchi on port ${status.port}, with placeholders instead of your connected credentials. ` +
        'Settings of your own in those files are refused, not merged.',
      button: 'Write settings',
    };
  }
  if (call.method === 'connectors.importGh') {
    return {
      message: 'Use the GitHub login of the gh command line?',
      detail:
        'Anchi reads the token of the gh CLI on the server (gh auth token) and stores it in the vault. It carries every scope of that login, so agents with the GitHub connection can act with all of them; a fine-grained token pasted instead is narrower.',
      button: 'Use this login',
    };
  }
  if (call.method === 'connectors.awsProfile') {
    const { profile } = call.params as { profile: string };
    return {
      message: `Connect AWS through the profile ${profile}?`,
      detail:
        'Anchi exports temporary credentials of this profile with the AWS CLI on the server, stores them in the vault and renews them before they expire. Agents with the AWS connection can do whatever the profile’s role allows: choose a profile with a narrow role.',
      button: 'Connect AWS',
    };
  }
  if (call.method === 'tasks.delete') {
    // The window names only an id; what is deleted is read from the daemon and shown here.
    const { taskId } = call.params as { taskId: string };
    const tree = (await read('tasks.tree', { taskId })) as TaskRow[];
    const task = tree.find((t) => t.id === taskId);
    if (!task) throw new Error('task not found');
    // The daemon deletes the task and what it delegated, not the tasks above it.
    const below = (id: string): TaskRow[] =>
      tree.filter((t) => t.parentId === id).flatMap((child) => [child, ...below(child.id)]);
    const delegated = below(taskId).length;
    return {
      message: `Delete this task of @${sanitizeLine(task.agentId)}?`,
      detail: `“${sanitizeLine(task.title).slice(0, 200)}” (${task.id})${delegated ? ` and the ${delegated} task${delegated === 1 ? '' : 's'} it delegated` : ''}, with their transcripts. A task that is still running is not deleted: cancel it first.\n\nAudit logs are kept. This cannot be undone.`,
      button: 'Delete task',
    };
  }
  if (call.method === 'skills.remove') {
    const id = String((call.params as { id?: unknown }).id ?? '');
    const agents = (await read('agents.list', {})) as AgentSummary[];
    const users = agents.filter((a) => a.skills?.includes(id)).map((a) => '@' + a.id);
    return {
      message: `Remove the skill ${id}?`,
      detail:
        (users.length
          ? `${users.join(', ')} ${users.length === 1 ? 'lists' : 'list'} it and will not start until it is taken out of ${users.length === 1 ? 'its' : 'their'} settings or added again.`
          : 'No agent lists it.') + ' Its files are deleted from the server.',
      button: 'Remove',
    };
  }
  return undefined;
}

/**
 * What stays of a machine in its team when this app forgets it: every member keeps the team's
 * directory, so forgetting a machine here does not take it out. Empty when the machine is in no
 * team, or cannot say.
 */
export function teamRemainder(directory: PeerDirectory | undefined, name: string): string {
  // An older daemon, or one without a peer listener, may answer with something else.
  const nodes = Array.isArray(directory?.nodes) ? directory.nodes : [];
  const others = nodes.filter((n) => n.node !== directory?.self);
  if (!others.length) return '';
  const labels = others.map((n) => sanitizeLine(n.label).slice(0, 40)).join(', ');
  return `${name} is in a team with ${labels}. Forgetting it here does not take it out of that team: ${others.length === 1 ? 'that machine goes' : 'those machines go'} on listing its agents, as offline once it is gone. To take it out, revoke it first (Settings → Machines → Link machines into a team).`;
}

/** The question before the desktop forgets a saved machine. */
export function forgetQuestion(
  saved: { name: string; target: string },
  directory: PeerDirectory | undefined,
): Confirmation {
  const name = sanitizeLine(saved.name);
  const team = teamRemainder(directory, name);
  return {
    message: `Forget ${name}?`,
    detail: `This app stops connecting to ${name} (${sanitizeLine(saved.target)}). Anchi on that machine keeps running with its agents, tasks and accounts; nothing there is deleted.${team ? `\n\n${team}` : ''}`,
    button: 'Forget machine',
  };
}

/** Checks a call from the window, asks what needs asking, then sends it. */
export async function guardedCall(
  method: unknown,
  params: unknown,
  read: Read,
  confirm: (question: Confirmation) => Promise<boolean>,
): Promise<unknown> {
  const call = checkCall(method, params);
  if (call.method === 'agents.delete') {
    const p = call.params as { agentId: string; confirm: string };
    const preview = (await read('agents.deletePreview', {
      agentId: p.agentId,
    })) as AgentDeletionPreview;
    if (preview.agentId !== p.agentId) throw new Error('agent changed; review deletion again');
    const references = [
      ...preview.delegatedBy.map((id) => `@${id}`),
      ...preview.delegatedByTemplates.map((id) => `template ${id}`),
    ];
    if (
      !(await confirm({
        message: `Delete @${p.agentId}?`,
        detail: `Permanently delete its agent file, ${preview.tasks} tasks and ${preview.delegated} delegated tasks with their transcripts, ${preview.triggers} triggers, and its home, sessions, skills and policy rules in the guest.\n\n${preview.running} running or queued tasks will be cancelled.${references.length ? `\nRemove its delegation grants from: ${references.map(sanitizeLine).join(', ')}.` : ''}\n\nAudit logs are kept. This cannot be undone.`,
        button: 'Delete agent',
      }))
    )
      throw new Error('cancelled');
    const latest = await read('agents.deletePreview', { agentId: p.agentId });
    if (JSON.stringify(latest) !== JSON.stringify(preview))
      throw new Error('Agent or tasks changed during confirmation; review deletion again.');
    return read(call.method, call.params);
  }
  const question = await confirmation(call, read);
  if (question && !(await confirm(question))) throw new Error('cancelled');
  return read(call.method, call.params);
}
