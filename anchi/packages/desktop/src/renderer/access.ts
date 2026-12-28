import { sanitizeLine } from '@anchi/core/sanitize';
import type { AgentSettingValues, FixedSettings, RoleInfo } from '@anchi/protocol';

export type Level = 'read' | 'comment' | 'ask' | 'write';
/** What a role may do with a connector, least first. */
export const LEVELS: { id: Level; label: string; words: string }[] = [
  { id: 'read', label: 'Reads only', words: 'reads' },
  {
    id: 'comment',
    label: 'Reads, comments on its pull request',
    words: 'reads and comments on pull requests in',
  },
  { id: 'ask', label: 'Writes after you approve', words: 'writes, after you approve, to' },
  { id: 'write', label: 'Writes', words: 'writes to' },
];

/** A role's access in one line: "Writes to GitHub, reads Slack". */
export function accessWords(access: Record<string, string>, name: (id: string) => string): string {
  const parts = Object.entries(access).map(
    ([id, level]) => `${LEVELS.find((l) => l.id === level)?.words ?? level} ${name(id)}`,
  );
  if (!parts.length) return 'Uses none of your accounts';
  const text = parts.join(', ');
  return text[0]!.toUpperCase() + text.slice(1);
}

/** One line of what an agent can or cannot reach. `warn` marks reach that skips an approval. */
export interface AccessLine {
  can: boolean;
  text: string;
  warn?: boolean;
}

/**
 * An agent's settings as a list of what it can and cannot reach, for someone who does not read
 * agent files. Every line follows from a setting: nothing is promised that the settings do not
 * say. `name` turns a connector id into what the user calls it.
 */
export function plainWords(
  values: Pick<
    AgentSettingValues,
    | 'connectors'
    | 'delegates'
    | 'roles'
    | 'keepFiles'
    | 'highRisk'
    | 'approvals'
    | 'triggers'
    | 'egress'
  >,
  fixed: Pick<FixedSettings, 'approvals' | 'egress' | 'sandbox' | 'delegates' | 'highRiskGlobal'>,
  name: (connector: string) => string = (id) => id,
  roles: RoleInfo[] = [],
): AccessLine[] {
  const lines: AccessLine[] = [];
  for (const id of values.connectors) {
    // The draft's approvals when the daemon sends them; an older one only has the fixed map.
    const mode = (values.approvals ?? fixed.approvals)[id];
    lines.push({
      can: true,
      text:
        mode === 'ask'
          ? `Acts through ${name(id)}; anything that writes waits for you`
          : `Acts through ${name(id)}; high-risk operations wait for you`,
    });
  }
  const delegates = values.delegates ?? fixed.delegates;
  if (delegates.length) {
    lines.push({
      can: true,
      text: `Hands work to ${delegates.map((d) => `@${sanitizeLine(d)}`).join(', ')}`,
    });
  }
  // Its reach through others: each role with the access its task agents may get.
  for (const id of values.roles ?? []) {
    const role = roles.find((r) => r.id === id);
    lines.push({
      can: true,
      text: `Makes ${sanitizeLine(id)} task agents${role ? `: ${accessWords(role.access, name)}` : ''}`,
    });
  }
  if (values.keepFiles)
    lines.push({ can: true, text: 'Saves its tasks’ files and conversations on this computer' });
  const egress = values.egress !== undefined ? values.egress : fixed.egress;
  lines.push(
    egress === null
      ? { can: true, text: 'Reaches any public website' }
      : egress.length
        ? { can: true, text: `Reaches only ${egress.map(sanitizeLine).join(', ')}` }
        : { can: false, text: 'Cannot reach any website of its own choosing' },
  );
  const triggers = values.triggers?.length ?? 0;
  if (triggers) {
    lines.push({
      can: true,
      warn: true,
      text: `Starts tasks by itself: ${triggers} ${triggers === 1 ? 'schedule' : 'schedules'}`,
    });
  }
  const exempt = [...new Set([...values.highRisk.disable, ...(fixed.highRiskGlobal ?? [])])];
  if (exempt.length) {
    lines.push({
      can: true,
      warn: true,
      text: `Does without asking: ${exempt.map(sanitizeLine).join(', ')}`,
    });
  }
  lines.push({ can: false, text: 'Cannot read any file on this computer' });
  lines.push({
    can: false,
    text: values.connectors.length
      ? 'Cannot use an account that is not switched on here'
      : `Cannot use any of your connected accounts${values.roles?.length ? ' itself' : ''}`,
  });
  if (!delegates.length && !values.roles?.length)
    lines.push({ can: false, text: 'Cannot hand work to another agent' });
  lines.push({
    can: false,
    text: 'Never sees a password or token: Anchi adds them outside its reach',
  });
  if (fixed.sandbox !== 'cell') {
    lines.push({
      can: true,
      text: `Runs with an extra sandbox inside its cell (${sanitizeLine(fixed.sandbox)})`,
    });
  }
  return lines;
}
