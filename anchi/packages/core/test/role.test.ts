import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  accessExceeds,
  addedAccess,
  patchAgentYaml,
  patchRoleYaml,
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

it('names what a change of access adds, and nothing it takes away', () => {
  const before = { github: 'comment', slack: 'write', linear: 'ask' } as const;
  expect(addedAccess(before, { github: 'read', slack: 'ask' })).toEqual([]);
  expect(addedAccess(before, before)).toEqual([]);
  // A comment goes out without the approval that ask promises.
  expect(addedAccess(before, { github: 'ask', linear: 'write', aws: 'read' })).toEqual([
    'github: ask',
    'linear: write',
    'aws: read',
  ]);
});

it('writes the roles of a conductor and whether it keeps files', () => {
  const file = '# lead\nruntime: codex\n';
  const conductor = patchAgentYaml(file, { roles: ['dev', 'sysop'], keepFiles: true });
  expect(conductor).toBe(`${file}roles: [dev, sysop]\nkeepFiles: true\n`);
  expect(patchAgentYaml(conductor, { roles: [], keepFiles: false })).toBe(file);
  // Over a template's value it has to say so.
  expect(patchAgentYaml('extends: t\n', { roles: [], keepFiles: false })).toBe(
    'extends: t\nroles: []\nkeepFiles: false\n',
  );
});

it('writes only the changed fields of a role file, whatever stands around them', () => {
  const files = [
    '',
    '# only a comment',
    'prompt: { text: x } # c\nmodels: { codex: a } # m\naccess: {}',
    'prompt:\n  text: |\n    old\n\n# next\nruntimes:\n  - codex\n  - claude-code\ndescription:\nskills: [a]\n',
    'description: >-\n  folded\n  text\nprompt:\n  text: "x"\n  # inside\n\nmaxTasks: 2 # two\n',
  ];
  const prompts = [
    'one',
    ' lead [ x ]\n\n  two # no comment\n',
    'a: b\n---\n- c',
    '# x\n\n\n',
    '\'q\' "q"',
  ];
  for (const file of files)
    for (const prompt of prompts) {
      const patch = {
        prompt,
        description: 'd: [ e ] # f',
        runtimes: ['codex' as const],
        models: {},
        access: { github: 'read' as const },
      };
      const next = patchRoleYaml(file, patch);
      const { models, ...rest } = patch;
      const { models: _, ...before } = (parse(file) ?? {}) as Record<string, unknown>;
      expect(parse(next), next).toEqual({ ...before, ...rest, prompt: { text: prompt } });
      for (const kept of file.match(/^(#|maxTasks|skills).*$/gm) ?? [])
        expect(next.split('\n'), next).toContain(kept);
      expect(patchRoleYaml(next, patch)).toBe(next);
    }
  expect(patchRoleYaml(files[3]!, {})).toBe(files[3]);
  for (const bad of ['- a', '{ runtimes: [codex] }', 'a: [', 'text'])
    expect(() => patchRoleYaml(bad, { description: 'x' }), bad).toThrow();
});
