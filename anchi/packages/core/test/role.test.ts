import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, it } from 'vitest';
import {
  accessExceeds,
  homeLayout,
  limitAccess,
  listRoleIds,
  loadRole,
  roleAgent,
} from '../src/index.ts';

let root: string;
const layout = () => homeLayout(root);
const write = (rel: string, content: string) => {
  mkdirSync(join(root, rel, '..'), { recursive: true });
  writeFileSync(join(root, rel), content);
};
const custom = (fields: string) => {
  write('roles/custom.yaml', `runtimes: [codex]\nprompt: { text: x }\n${fields}`);
  return loadRole('custom', layout());
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'anchi-role-'));
});

it('ships roles, and a file replaces the fields it sets as a whole', () => {
  expect(listRoleIds(layout())).toEqual(['dev', 'reviewer', 'sysop']);
  const shipped = loadRole('sysop', layout());
  expect(shipped.access).toEqual({ github: 'read', aws: 'read' });
  write('roles/sysop.yaml', 'access: { slack: read }\n');
  const own = loadRole('sysop', layout());
  // Not merged: what the user left out of the list is gone.
  expect(own.access).toEqual({ slack: 'read' });
  expect(own.prompt).toBe(shipped.prompt);
  write('roles/sysop.yaml', '');
  expect(loadRole('sysop', layout()).access).toEqual(shipped.access);
});

it('refuses roles that cannot be held to what they say', () => {
  for (const bad of [
    'access: { aws: comment }',
    'access: { notion: read }',
    'access: { github: admin }',
    'connectors: [github]',
    'runtimes: []',
    'runtimes: [codex, codex]',
    'rules: [{ repos: ["*"], text: x }]',
    'rules: [{ repos: ["a/*"] }]',
    'rules: [{ repos: ["a/*"], text: x, file: y }]',
    'rules: [{ repos: ["a/*"], file: missing.md }]',
    'image: missing',
  ]) {
    write('roles/dev.yaml', `${bad}\n`);
    expect(() => loadRole('dev', layout()), bad).toThrow();
  }
  write('roles/dev.yaml', '- a\n');
  expect(() => loadRole('dev', layout())).toThrow('list of fields');
  for (const id of ['nobody', '../agents/x', 'constructor'])
    expect(() => loadRole(id, layout()), id).toThrow('not found');
});

it('compares access by what each level includes', () => {
  const role = (level: string) => custom(`access: { github: ${level} }\n`);
  const allowed = (most: string) =>
    (['read', 'comment', 'ask', 'write'] as const).filter(
      (github) => !accessExceeds(role(most), { github }),
    );
  expect(allowed('read')).toEqual(['read']);
  expect(allowed('comment')).toEqual(['read', 'comment']);
  // A comment goes out without the approval "ask" promises.
  expect(allowed('ask')).toEqual(['read', 'ask']);
  expect(allowed('write')).toEqual(['read', 'comment', 'ask', 'write']);
  expect(accessExceeds(role('write'), { aws: 'read' })).toContain('no access to aws');

  expect(limitAccess(role('read'), { github: 'write', aws: 'write' })).toEqual({ github: 'read' });
  expect(limitAccess(role('ask'), { github: 'write' })).toEqual({ github: 'ask' });
  expect(limitAccess(role('ask'), { github: 'comment' })).toEqual({ github: 'read' });
  expect(limitAccess(role('comment'), { github: 'ask' })).toEqual({ github: 'read' });
  expect(limitAccess(role('write'), { github: 'comment' })).toEqual({ github: 'comment' });
});

it('adds the rules of the repository, and gives no connectors by itself', () => {
  write('roles/rules/company.md', 'Company rule.\n');
  const role = custom(
    'access: { github: write }\nmodels: { codex: gpt-x }\nrules:\n' +
      '  - { repos: ["Acme/*"], file: rules/company.md }\n' +
      '  - { repos: ["me/app"], text: My rule. }\n',
  );
  const text = (repo?: string) => roleAgent(role, 'codex', repo).prompt.text;
  expect(text('acme/api')).toBe('x\n\n## Rules for acme/api\n\nCompany rule.');
  expect(text('me/app')).toContain('My rule.');
  for (const none of ['me/app2', 'acme2/api', undefined]) expect(text(none)).toBe('x');
  expect(roleAgent(role)).toMatchObject({ runtime: 'codex', model: 'gpt-x', connectors: [] });
});
