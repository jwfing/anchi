import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { homeLayout, loadRole } from '@anchi/core';
import { beforeEach, expect, it } from 'vitest';
import { roleSettings, updateRoleFile } from '../src/role-settings.ts';

let root: string;
const layout = () => homeLayout(root);
const path = (rel: string) => join(root, rel);
const write = (rel: string, content: string) => {
  mkdirSync(path(`${rel}/..`), { recursive: true });
  writeFileSync(path(rel), content);
};
const text = (rel: string) => readFileSync(path(rel), 'utf8');
const save = (id: string, patch: object) => {
  const { base } = updateRoleFile(layout(), id, patch, {});
  return updateRoleFile(layout(), id, patch, { apply: true, base });
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'anchi-role-settings-'));
});

it('never writes outside the roles folder through a prompt file', () => {
  write('secret.md', 'mine');
  for (const [name, file] of [
    ['up', '../secret.md'],
    ['absolute', path('secret.md')],
    ['link', 'link.md'],
  ] as const) {
    write(`roles/${name}.yaml`, `runtimes: [codex]\nprompt: { file: ${file} }\n`);
    if (name === 'link') symlinkSync(path('secret.md'), path('roles/link.md'));
    expect(roleSettings(layout(), name), name).toMatchObject({ promptEditable: false });
    const preview = updateRoleFile(layout(), name, { prompt: 'x' }, {});
    expect(preview.errors[0], name).toContain('edit that file');
    expect(() => save(name, { prompt: 'x' }), name).toThrow('cannot save');
    expect(text('secret.md')).toBe('mine');
    // Its other settings can still be changed.
    expect(save(name, { description: 'd' }).applied, name).toBe(true);
  }
});

it('refuses what a role cannot be, and writes nothing', () => {
  for (const bad of [
    { access: { github: 'admin' } },
    { runtimes: [] },
    { runtimes: ['codex', 'codex'] },
    { models: { codex: 'a b' } },
    { prompt: '' },
    { prompt: ' \n' },
    { skills: ['x'] },
    { maxTasks: 5 },
    { rules: [] },
  ])
    expect(() => updateRoleFile(layout(), 'dev', bad, {}), JSON.stringify(bad)).toThrow('invalid');
  // Levels nothing enforces.
  for (const access of [{ aws: 'comment' }, { notion: 'read' }]) {
    expect(updateRoleFile(layout(), 'dev', { access }, {}).errors).toHaveLength(1);
    expect(() => save('dev', { access }), JSON.stringify(access)).toThrow('cannot save');
  }
  for (const id of ['nope', '../agents/dev', '__proto__'])
    expect(() => updateRoleFile(layout(), id, { description: 'x' }, {}), id).toThrow('no role');
  expect(existsSync(path('roles'))).toBe(false);
});

it('gives a shipped role a file with only what differs', () => {
  const before = loadRole('reviewer', layout());
  expect(roleSettings(layout(), 'reviewer').file).toBeUndefined();
  const patch = { runtimes: ['claude-code'], models: { 'claude-code': 'claude-opus-5-6' } };
  expect(updateRoleFile(layout(), 'reviewer', patch, {})).toMatchObject({
    errors: [],
    applied: false,
    diff: '+ runtimes: [claude-code]\n+ models: { claude-code: claude-opus-5-6 }',
  });
  expect(existsSync(path('roles'))).toBe(false);
  expect(save('reviewer', patch).applied).toBe(true);
  expect(text('roles/reviewer.yaml')).toBe(
    'runtimes: [claude-code]\nmodels: { claude-code: claude-opus-5-6 }\n',
  );
  expect(statSync(path('roles/reviewer.yaml')).mode & 0o777).toBe(0o600);
  const after = loadRole('reviewer', layout());
  expect(after).toMatchObject({ prompt: before.prompt, access: before.access });
  // No change is no file.
  expect(save('sysop', {}).applied).toBe(true);
  expect(readdirSync(path('roles'))).toEqual(['reviewer.yaml']);
});

it('keeps the rest of the file, and writes instructions where they come from', () => {
  write(
    'roles/dev.yaml',
    '# note\nruntimes: [codex]   # one\naccess: { github: write }\nprompt: { file: prompts/dev.md }\nrules:\n  - { repos: ["a/*"], text: Rule. }\n',
  );
  write('roles/prompts/dev.md', 'Old.\n');
  expect(roleSettings(layout(), 'dev')).toMatchObject({
    promptEditable: true,
    current: { prompt: 'Old.\n' },
    rules: [{ repos: ['a/*'], text: 'Rule.' }],
  });
  const patch = { access: { github: 'write', linear: 'read' }, prompt: 'New.\nTwo.\n' };
  const preview = updateRoleFile(layout(), 'dev', patch, {});
  expect(preview.diff).toContain('+ access: { github: write, linear: read }');
  expect(preview.diff).toContain('- Old.\n+ New.\n+ Two.');
  save('dev', patch);
  expect(text('roles/prompts/dev.md')).toBe('New.\nTwo.\n');
  // Only the changed line is written again.
  expect(text('roles/dev.yaml')).toBe(
    '# note\nruntimes: [codex]   # one\naccess: { github: write, linear: read }\nprompt: { file: prompts/dev.md }\nrules:\n  - { repos: ["a/*"], text: Rule. }\n',
  );

  write('roles/own.yaml', 'runtimes: [codex]\nprompt: { text: x }\n');
  save('own', { prompt: 'One: "a"\n# not a comment\n' });
  expect(loadRole('own', layout()).prompt).toBe('One: "a"\n# not a comment\n');
});

it('refuses to save over a change made after the review, in either file', () => {
  write('roles/dev.yaml', 'prompt: { file: dev.md }\n');
  write('roles/dev.md', 'Old.');
  const patch = { description: 'mine' };
  for (const [file, content] of [
    ['roles/dev.md', 'Someone else.'],
    ['roles/dev.yaml', 'description: theirs\nprompt: { file: dev.md }\n'],
  ] as const) {
    const { base } = updateRoleFile(layout(), 'dev', patch, {});
    write(file, content);
    expect(() => updateRoleFile(layout(), 'dev', patch, { apply: true, base }), file).toThrow(
      'changed since',
    );
    expect(() => updateRoleFile(layout(), 'dev', patch, { apply: true }), file).toThrow();
    expect(text(file)).toBe(content);
  }
});

it('warns about what is not connected or not supported here', () => {
  const inventory = {
    skills: [],
    agents: [],
    connectors: [
      { id: 'aws', connected: false },
      { id: 'gmail', connected: true, unsupported: true as const },
    ],
    runtimes: [{ id: 'hermes' as const, connected: true, unsupported: true as const }],
  };
  const patch = { access: { aws: 'read', gmail: 'ask' }, runtimes: ['hermes'] };
  expect(updateRoleFile(layout(), 'dev', patch, { inventory }).warnings).toEqual([
    'aws is not connected yet',
    'gmail does not work in task sandboxes: tasks fail here',
    'runtime hermes does not work in task sandboxes: tasks fail here',
  ]);
  // What the role had already is not said again.
  write('roles/dev.yaml', 'access: { aws: read }\n');
  const again = { access: { aws: 'write' } };
  expect(updateRoleFile(layout(), 'dev', again, { inventory }).warnings).toEqual([]);
});

it('makes a new role, and never over another role or an agent', () => {
  write('agents/lead.yaml', 'runtime: codex\n');
  write('roles/own.yml', 'runtimes: [codex]\nprompt: { text: x }\n');
  const patch = {
    description: 'Draws screens',
    runtimes: ['codex'],
    access: { github: 'read' },
    prompt: 'You draw.\nTwo lines.\n',
  };
  const make = (id: string, p: object = patch, apply = false, base?: string) =>
    updateRoleFile(layout(), id, p, { create: true, apply, base });
  for (const [id, why] of [
    ['dev', 'a role dev already'],
    ['own', 'a role own already'],
    ['lead', 'an agent is named lead'],
    ['builder', 'an agent is named builder'],
    ['../x', 'lowercase'],
    ['Up', 'lowercase'],
    ['__proto__', 'lowercase'],
  ] as const)
    expect(() => make(id, patch, true, make('ok').base), id).toThrow(why);
  // Not a whole role yet.
  for (const part of [{ runtimes: ['codex'] }, { prompt: 'x' }]) {
    expect(make('designer', part).errors, JSON.stringify(part)).toHaveLength(1);
    const { base } = make('designer', part);
    expect(() => make('designer', part, true, base)).toThrow('cannot save');
  }
  const { base, errors } = make('designer');
  expect(errors).toEqual([]);
  expect(readdirSync(path('roles'))).toEqual(['own.yml']);
  expect(() => make('designer', patch, true)).toThrow('review again');
  expect(make('designer', patch, true, base).applied).toBe(true);
  expect(loadRole('designer', layout())).toMatchObject(patch);
  expect(statSync(path('roles/designer.yaml')).mode & 0o777).toBe(0o600);
  expect(() => make('designer', patch, true, base)).toThrow('a role designer already');
  // From here on it is changed like any other.
  save('designer', { access: {} });
  expect(roleSettings(layout(), 'designer').current.access).toEqual({});
});
