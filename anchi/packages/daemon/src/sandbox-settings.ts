import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HomeLayout } from '@anchi/core';
import type { CloudProvider, SandboxSettingsInfo } from '@anchi/protocol';
import { isMap, isNode, isScalar, parseDocument, type Scalar } from 'yaml';
import { z } from 'zod';
import { writeAtomic } from './builder.ts';
import { replaceFile } from './settings.ts';

/**
 * Where task sandboxes run: `sandboxes` in ~/.anchi/settings.yaml. This computer always uses
 * Docker Sandboxes; the cloud is one of the providers below, once the user has chosen it.
 */

/** A new provider needs its name here and in the protocol, and a SandboxBackend. */
export const CLOUD_PROVIDERS = ['instabox'] as const satisfies readonly CloudProvider[];
export type BackendName = 'sbx' | CloudProvider;
export const BACKENDS: readonly BackendName[] = ['sbx', ...CLOUD_PROVIDERS];

/** Where a sandbox runs, as conductors name it: on this computer, or in the cloud. */
export const PLACES = ['local', 'remote'] as const;
export type SandboxPlace = (typeof PLACES)[number];
export const placeOf = (backend: BackendName): SandboxPlace =>
  backend === 'sbx' ? 'local' : 'remote';

export interface SandboxSettings {
  /** For agents, and for roles when `taskAgents` is absent. */
  default: BackendName;
  /** Exceptions by agent or role, from the older form of the setting. */
  agents: Record<string, BackendName>;
  /** The cloud provider that is on, also when nothing goes there by default. */
  cloud?: CloudProvider;
  /** For task agents made from roles. */
  taskAgents?: BackendName;
}

const choiceSchema = z.strictObject({
  cloud: z.enum(CLOUD_PROVIDERS).nullable(),
  taskAgents: z.enum(PLACES),
});
export type SandboxChoice = z.infer<typeof choiceSchema>;
const NO_CLOUD = 'task agents cannot run in the cloud while no provider is chosen';

/**
 * Undefined when the user has not turned sandboxes on; a setting it cannot read throws. Besides
 * `{cloud, taskAgents}` it takes the older forms: a backend, or `{default, agents}`.
 */
export function sandboxSettings(value: unknown): SandboxSettings | undefined {
  if (value === undefined || value === null || value === false) return undefined;
  if (typeof value === 'object' && ('taskAgents' in value || 'cloud' in value)) {
    const parsed = choiceSchema
      .extend({ cloud: choiceSchema.shape.cloud.default(null) })
      .extend({ taskAgents: choiceSchema.shape.taskAgents.default('local') })
      .safeParse(value);
    if (!parsed.success)
      throw new Error(`settings.yaml: sandboxes: ${z.prettifyError(parsed.error)}`);
    const { cloud, taskAgents } = parsed.data;
    if (taskAgents === 'remote' && !cloud) throw new Error(`settings.yaml: sandboxes: ${NO_CLOUD}`);
    return {
      default: 'sbx',
      agents: {},
      ...(cloud ? { cloud } : {}),
      taskAgents: taskAgents === 'remote' ? cloud! : 'sbx',
    };
  }
  const backend = (v: unknown): BackendName => {
    if (BACKENDS.includes(v as BackendName)) return v as BackendName;
    throw new Error(`settings.yaml: sandboxes must be ${BACKENDS.join(' or ')}`);
  };
  if (typeof value === 'string') return { default: backend(value), agents: {} };
  const { default: fallback, agents } = value as { default?: unknown; agents?: unknown };
  return {
    default: backend(fallback),
    agents: Object.fromEntries(
      Object.entries((agents ?? {}) as Record<string, unknown>).map(([id, v]) => [id, backend(v)]),
    ),
  };
}

/** Where the tasks of an agent or a role run when nobody chose. */
export function configuredBackend(
  settings: SandboxSettings,
  id: string,
  role: boolean,
): BackendName {
  return (
    (Object.hasOwn(settings.agents, id) ? settings.agents[id] : undefined) ??
    (role ? settings.taskAgents : undefined) ??
    settings.default
  );
}

/** The backends the settings name: no other is ever used, as a cloud one costs money. */
export function enabledBackends(settings: SandboxSettings): BackendName[] {
  const named = new Set([settings.default, settings.cloud, ...Object.values(settings.agents)]);
  return BACKENDS.filter((b) => named.has(b));
}

/** The settings as the app shows them. */
export function sandboxSettingsInfo(
  settings: SandboxSettings | undefined,
  roles: string[],
): SandboxSettingsInfo {
  const providers = [...CLOUD_PROVIDERS];
  if (!settings) return { on: false, cloud: null, taskAgents: 'local', exceptions: [], providers };
  const cloud = CLOUD_PROVIDERS.find((p) => enabledBackends(settings).includes(p)) ?? null;
  const places = new Set(roles.map((id) => placeOf(configuredBackend(settings, id, true))));
  return {
    on: true,
    cloud,
    taskAgents: places.size > 1 ? null : ([...places][0] ?? 'local'),
    exceptions: Object.keys(settings.agents),
    providers,
    ...(settings.default === 'sbx' ? {} : { agentsInCloud: true }),
  };
}

/** People write settings.yaml by hand: every line but the entry's own stays exactly as it is. */
function withSandboxes(text: string, written: string): string {
  const doc = parseDocument(text);
  if (doc.errors.length || (doc.contents !== null && (!isMap(doc.contents) || doc.contents.flow)))
    throw new Error('settings.yaml is not a list of settings, one per line; correct it first');
  const pair = doc.contents?.items.find((p) => isScalar(p.key) && p.key.value === 'sandboxes');
  if (!pair) return `${text}${text && !text.endsWith('\n') ? '\n' : ''}${written}\n`;
  const key = pair.key as Scalar;
  const end = isNode(pair.value) ? pair.value.range![1] : key.range![1] + 1;
  const newline = text[end - 1] === '\n' ? '\n' : '';
  return text.slice(0, key.range![0]) + written + newline + text.slice(end);
}

/** Writes `sandboxes`, leaving the rest of settings.yaml as it is. */
export function writeSandboxSettings(layout: HomeLayout, raw: unknown): SandboxSettings {
  const parsed = choiceSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`invalid sandboxes: ${z.prettifyError(parsed.error)}`);
  const { cloud, taskAgents } = parsed.data;
  if (taskAgents === 'remote' && !cloud) throw new Error(NO_CLOUD);
  const file = join(layout.root, 'settings.yaml');
  const there = existsSync(file);
  const value = { ...(cloud ? { cloud } : {}), taskAgents };
  const written = `sandboxes: { ${cloud ? `cloud: ${cloud}, ` : ''}taskAgents: ${taskAgents} }`;
  const text = withSandboxes(there ? readFileSync(file, 'utf8') : '', written);
  if (there) replaceFile(file, text);
  else writeAtomic(file, text, true);
  return sandboxSettings(value)!;
}
