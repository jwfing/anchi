import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import {
  ConfigError,
  type HomeLayout,
  idSchema,
  listAgentIds,
  listRoleIds,
  loadRole,
  patchRoleYaml,
  type Role,
  resolvePath,
  rolePatchSchema,
} from '@anchi/core';
import type { RolePatch, RoleSettings, RoleUpdate } from '@anchi/protocol';
import { z } from 'zod';
import { writeAtomic } from './builder.ts';
import type { ReferenceInventory } from './inventory.ts';
import { digest, lineDiff, replaceFile } from './settings.ts';

const read = (file: string | undefined) =>
  file && existsSync(file) ? readFileSync(file, 'utf8') : '';

/**
 * The file a role's prompt comes from, if any, and whether it may be written here: only one that
 * really is in the roles folder, so a role file cannot make Anchi overwrite another file.
 */
function promptSource(
  layout: HomeLayout,
  role: Pick<Role, 'file' | 'promptFile'>,
): { file: string; editable: boolean } | null {
  if (role.promptFile === undefined) return null;
  const file = resolvePath(role.promptFile, role.file ? dirname(role.file) : layout.rolesDir);
  try {
    const real = realpathSync(file);
    return { file: real, editable: real.startsWith(realpathSync(layout.rolesDir) + sep) };
  } catch {
    return { file, editable: false };
  }
}

const baseOf = (yaml: string, prompt: string) => digest(`${yaml}\0${prompt}`);

function known(layout: HomeLayout, id: string): void {
  if (!listRoleIds(layout).includes(id)) throw new Error(`there is no role ${id}`);
}

/** Refuses an id that is taken: a role's file must never hide or replace another one. */
function free(layout: HomeLayout, id: string): void {
  if (!idSchema.safeParse(id).success)
    throw new Error('a role id has lowercase letters, digits and dashes, 40 at most');
  if (listRoleIds(layout).includes(id)) throw new Error(`there is a role ${id} already`);
  // An agent hides a role of the same name.
  if (id === 'builder' || listAgentIds(layout).includes(id))
    throw new Error(`an agent is named ${id}; choose another name`);
}

const NEW_ROLE = { access: {}, runtimes: [], file: undefined, promptFile: undefined };

/** A role as the settings page shows it. Throws when its file cannot be used. */
export function roleSettings(layout: HomeLayout, id: string): RoleSettings {
  known(layout, id);
  const role = loadRole(id, layout);
  const source = promptSource(layout, role);
  return {
    id,
    current: {
      description: role.description,
      runtimes: role.runtimes,
      models: role.models,
      access: role.access,
      prompt: role.prompt,
    },
    ...(role.file ? { file: role.file } : {}),
    ...(source ? { promptFile: source.file, promptEditable: source.editable } : {}),
    rules: role.rules,
    skills: role.skills,
    keepFiles: role.keepFiles === true,
    ...(role.differentRuntimeFrom ? { differentRuntimeFrom: role.differentRuntimeFrom } : {}),
  };
}

/**
 * The change a patch makes to a role's file, or to the file its prompt comes from, checked as the
 * whole role. A shipped role gets a file with only what differs. With `apply` it is written, if
 * nothing changed since the reviewed diff was made (`base`). With `create` the role is a new one.
 */
export function updateRoleFile(
  layout: HomeLayout,
  id: string,
  raw: unknown,
  opts: { apply?: boolean; base?: string; inventory?: ReferenceInventory; create?: boolean },
): RoleUpdate {
  if (opts.create) free(layout, id);
  else known(layout, id);
  const parsed = rolePatchSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`invalid role settings: ${z.prettifyError(parsed.error)}`);
  const patch: RolePatch = parsed.data;
  const role: Pick<Role, 'access' | 'runtimes' | 'file' | 'promptFile'> = opts.create
    ? NEW_ROLE
    : loadRole(id, layout);
  const source = promptSource(layout, role);
  const text = read(role.file);
  const promptText = read(source?.file);
  const base = baseOf(text, promptText);
  const errors: string[] = [];
  const warnings: string[] = [];

  const { prompt, ...fields } = patch;
  if (prompt !== undefined && source && !source.editable)
    errors.push(`the instructions come from ${source.file}; edit that file`);
  const nextPrompt = source && prompt !== undefined ? prompt : promptText;
  const next = patchRoleYaml(text, source ? fields : patch);
  try {
    loadRole(id, layout, next);
    if (source && !nextPrompt.trim()) errors.push('the instructions are empty');
  } catch (err) {
    errors.push(err instanceof ConfigError ? err.message.trim() : String(err));
  }
  // Only about what is new: the rest was so before.
  for (const connector of Object.keys(patch.access ?? {})) {
    if (connector in role.access) continue;
    const c = opts.inventory?.connectors.find((x) => x.id === connector);
    if (c?.unsupported)
      warnings.push(`${connector} does not work in task sandboxes: tasks fail here`);
    else if (c?.connected === false) warnings.push(`${connector} is not connected yet`);
  }
  for (const runtime of patch.runtimes ?? []) {
    if (role.runtimes.includes(runtime)) continue;
    const r = opts.inventory?.runtimes?.find((x) => x.id === runtime);
    if (r?.unsupported)
      warnings.push(`runtime ${runtime} does not work in task sandboxes: tasks fail here`);
    else if (r?.connected === false) warnings.push(`runtime ${runtime} is not connected yet`);
  }
  const result: RoleUpdate = {
    diff: [
      lineDiff(text, next),
      ...(source && nextPrompt !== promptText
        ? [`@@ ${source.file} @@\n${lineDiff(promptText, nextPrompt)}`]
        : []),
    ]
      .filter(Boolean)
      .join('\n'),
    errors,
    warnings,
    base,
    applied: false,
  };
  if (!opts.apply) return result;
  if (opts.base !== base) throw new Error(`role ${id} changed since you reviewed it; review again`);
  if (errors.length) throw new Error(`cannot save: ${errors.join('; ')}`);
  if (source && nextPrompt !== promptText) replaceFile(source.file, nextPrompt);
  if (next !== text) {
    if (role.file) replaceFile(role.file, next);
    else writeAtomic(join(layout.rolesDir, `${id}.yaml`), next, true);
  }
  return { ...result, applied: true };
}
