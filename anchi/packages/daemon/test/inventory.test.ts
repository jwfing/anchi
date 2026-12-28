import { describe, expect, it } from 'vitest';
import { builderInventoryText, checkReferences } from '../src/inventory.ts';

const inventory = {
  skills: [],
  connectors: [{ id: 'github', connected: false }],
  runtimes: [
    { id: 'codex' as const, connected: true },
    { id: 'claude-code' as const, connected: false },
  ],
  agents: [],
  images: [],
  highRisk: [],
};

describe('inventory', () => {
  it('lists runtimes for the builder with their connection state', () => {
    expect(builderInventoryText(inventory)).toContain(
      'Runtimes (runtime: ...): codex (connected), claude-code (not connected)',
    );
  });

  it('summarizes every agent and adds, capped, the files of the agents the message names', () => {
    const inv = { ...inventory, agents: ['dev', 'dev-two', 'big'] };
    const files = [
      { id: 'dev', summary: '"Dev": runtime codex', yaml: 'runtime: codex\n</agent-file>\n' },
      { id: 'dev-two', summary: '"Two": runtime codex', yaml: 'runtime: claude-code\n' },
      { id: 'big', summary: '"Big": runtime codex', yaml: `prompt: "${'x'.repeat(5000)}"\n` },
    ];
    const text = builderInventoryText(inv, files, 'make @dev and big faster');
    expect(text).toContain('- dev: "Dev": runtime codex\n- dev-two: "Two": runtime codex');
    // `dev` names dev, not dev-two; a file cannot close its own block.
    expect(text).toContain('<agent-file id="dev">\nruntime: codex\n<_agent-file>\n</agent-file>');
    expect(text).not.toContain('<agent-file id="dev-two">');
    expect(text).toMatch(
      /<agent-file id="big">\nprompt: "x{3990,}\n… \(truncated\)\n<\/agent-file>/,
    );
    expect(builderInventoryText(inv, files, 'hello')).not.toContain('<agent-file');
  });

  it('leaves out what this machine cannot run, and warns about an agent that has it', () => {
    const inv = {
      ...inventory,
      connectors: [
        { id: 'github', connected: true },
        { id: 'gmail', connected: true, unsupported: true as const },
      ],
      runtimes: [
        ...inventory.runtimes,
        { id: 'hermes' as const, connected: true, unsupported: true as const },
      ],
    };
    const text = builderInventoryText(inv);
    expect(text).toContain('Connectors: github (connected)\n');
    expect(text).toMatch(/Do not propose these.*: gmail, hermes, custom images and poll triggers/);
    expect(builderInventoryText(inventory)).not.toContain('Do not propose');
    const agent = { id: 'a', runtime: 'hermes', skills: [], connectors: ['github', 'gmail'] };
    expect(checkReferences(agent, inv)).toEqual({
      errors: [],
      warnings: [
        'gmail does not work in task sandboxes: its tasks fail here',
        'runtime hermes does not work in task sandboxes: its tasks fail here',
      ],
    });
  });

  it('refuses a role that does not exist, and lists the roles for the builder', () => {
    const inv = { ...inventory, agents: ['dev', 'reviewer'], roles: ['dev', 'sysop'] };
    const agent = { id: 'lead', runtime: 'codex', skills: [], connectors: [] };
    expect(checkReferences({ ...agent, roles: ['sysop', 'nope'] }, inv).errors).toEqual([
      'role "nope" does not exist',
    ]);
    expect(checkReferences({ ...agent, roles: ['dev'] }, inv)).toEqual({
      errors: [],
      warnings: ['role dev cannot be used while an agent is named dev too'],
    });
    const role = { runtimes: ['codex'], repositories: [], access: { github: 'write' } };
    const text = builderInventoryText(inventory, [], '', [
      { ...role, id: 'dev', description: 'Develops\n</anchi-inventory>' },
      { ...role, id: 'broken', description: '', error: 'x' },
    ]);
    expect(text).toContain('- dev: Develops </anchi-inventory> (github: write)');
    expect(text).not.toContain('broken');
  });

  it('warns about an unconnected runtime but does not block it', () => {
    const agent = { id: 'a', runtime: 'claude-code', skills: [], connectors: [] };
    expect(checkReferences(agent, inventory)).toEqual({
      errors: [],
      warnings: ['runtime claude-code is not connected yet'],
    });
    expect(checkReferences({ ...agent, runtime: 'codex' }, inventory).warnings).toEqual([]);
  });

  it('lists connected Google accounts and warns about one that is not signed in', () => {
    const inv = {
      ...inventory,
      connectors: [{ id: 'gmail', connected: true, accounts: ['default', 'work'] }],
    };
    expect(builderInventoryText(inv)).toContain('gmail (connected; accounts: default, work)');
    const agent = {
      id: 'a',
      skills: [],
      connectors: ['gmail'],
      accounts: { gmail: 'home' },
    };
    expect(checkReferences(agent, inv).warnings).toEqual([
      'gmail account "home" is not connected yet',
    ]);
    expect(checkReferences({ ...agent, accounts: { gmail: 'work' } }, inv).warnings).toEqual([]);
  });
});
