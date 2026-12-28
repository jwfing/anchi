import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { homeLayout } from '@anchi/core';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Guest, type ExecResult, type GuestTransport } from '../src/guest.ts';
import { Hub, type HubOptions } from '../src/hub.ts';
import { Store } from '../src/store.ts';
import type { TaskStep } from '../src/workflows.ts';

const RUNNER = join(import.meta.dirname, 'fixtures/fake-runner.mjs');
let root: string;
let store: Store;
let hub: Hub;
let starts: string[][];
let execs: string[][];
/** The fake runner reads only the first line of its input. */
let firstLine: string;
/** As task sandboxes report it; undefined: every home is kept. */
let files: ReturnType<NonNullable<HubOptions['files']>>;
const sandboxes = {
  remote: () => false,
  kept: (): string[] => [],
  places: (): ('local' | 'remote')[] => ['local'],
  defaultPlace: () => 'local' as const,
};

class Transport implements GuestTransport {
  spawn(args: string[]) {
    starts.push(args);
    return spawn(process.execPath, [RUNNER], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, FAKE_FIRST_LINE: firstLine },
    });
  }
  async exec(args: string[]): Promise<ExecResult> {
    execs.push(args);
    const value =
      args[0] === 'anchi-image'
        ? { present: true }
        : { clean: true, findings: [], files: 0, rows: [] };
    return { code: 0, stdout: JSON.stringify(value), stderr: '' };
  }
}

const write = (rel: string, content: string) => {
  mkdirSync(join(root, rel, '..'), { recursive: true });
  writeFileSync(join(root, rel), content);
};
// The fake runner does what its input says: "call <tool> <json>" is an agent using a tool.
const call = (tool: string, args: object) => `call ${tool} ${JSON.stringify(args)}`;
/** One turn of the conductor, new or in its task, that uses one tool. */
async function turn(tool: string, args: object, task?: string, agent = 'lead') {
  const text = call(tool, args);
  const id = (task ? hub.sendTask(task, text) : hub.createTask(agent, text)).id;
  const done = await hub.wait(id);
  await new Promise((r) => setImmediate(r));
  return { ...(JSON.parse(done.result!) as { ok: boolean; result?: any; error?: string }), id };
}
const accessOf = (args: string[]) =>
  args[14] ? JSON.parse(Buffer.from(args[14], 'base64url').toString()) : undefined;
const stepOf = (task: string) => store.taskStep<TaskStep>(task)!;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'anchi-roles-'));
  write('agents/lead.yaml', 'runtime: codex\nroles: [dev, reviewer, sysop]\n');
  write('agents/other.yaml', 'runtime: codex\ndelegates: [dev]\n');
  starts = [];
  execs = [];
  firstLine = '1';
  files = undefined;
  store = new Store(join(root, 'anchi.db'));
  hub = new Hub({
    layout: homeLayout(root),
    store,
    guest: new Guest(new Transport()),
    files: () => files,
  });
});
afterEach(async () => {
  await hub.shutdown();
  store.close();
});

it('refuses whatever goes beyond the role or the conductor', async () => {
  write('roles/dev.yaml', 'rules: [{ repos: ["a/*"], text: Rule. }]\n');
  const refused = async (args: object, why: string | RegExp) => {
    const r = await turn('anchi_spawn', { task: 'x', repository: 'a/b', ...args });
    expect(r, JSON.stringify(args)).toMatchObject({ ok: false });
    expect(r.error).toMatch(why);
  };
  await refused({ role: 'sysop', access: { github: 'write' } }, /github: read, not write/);
  await refused({ role: 'dev', access: { aws: 'read' } }, /no access to aws/);
  await refused({ role: 'reviewer' }, /needs pull_request/);
  await refused({ role: 'reviewer', pull_request: 'c/d#1' }, /not in the repository/);
  await refused({ role: 'dev', repository: undefined }, /name the repository/);
  await refused({ role: 'dev', runtime: 'hermes' }, /not hermes/);
  await refused({ role: 'dev', repository: 'a/b\n## Rules' }, /owner\/repo/);
  await refused({ role: 'merger' }, /may not use the role/);
  await refused({ role: 'dev', connectors: ['aws'] }, /invalid arguments/);
  // Nothing started but the conductor's own cells.
  expect(new Set(starts.map((a) => a[3])).size).toBe(1);
  // Only conductors have the tool; a role is not an agent to delegate to or to talk to.
  expect((await turn('anchi_spawn', { role: 'dev', task: 'x' }, undefined, 'other')).error).toMatch(
    /unknown tool/,
  );
  const delegated = await turn(
    'anchi_delegate_task',
    { agent: 'dev', task: 'x' },
    undefined,
    'other',
  );
  expect(delegated.error).toMatch(/is a role/);
  expect(() => hub.createTask('dev', 'x')).toThrow('is a role');
});

it('makes a task agent with the access, rules and result it was asked for', async () => {
  const hand = call('anchi_submit_result', { result: { pr: 'a/b#7' } });
  const made = await turn('anchi_spawn', {
    role: 'dev',
    task: hand,
    access: { github: 'ask' },
    result: { pr: 'pull-request' },
  });
  expect(made).toMatchObject({ ok: true, result: { agent: 'dev', status: 'done' } });
  const { task } = made.result;
  expect(store.getTask(task)).toMatchObject({
    parentId: made.id,
    depth: 1,
    runtime: 'claude-code',
  });
  expect(stepOf(task)).toMatchObject({ access: { github: 'ask' }, commentOn: null });
  expect(hub.summaries().find((a) => a.id === 'dev')).toMatchObject({ role: true });
  // Not used yet: not in the list.
  expect(hub.summaries().some((a) => a.id === 'sysop')).toBe(false);
  // Another conductor's task cannot reach it.
  expect((await turn('anchi_task_status', { task })).error).toMatch(/not delegated by this task/);
  expect(() => hub.retryTask(task, true)).toThrow();
});

it('returns what was handed in, and not the answer to an earlier message', async () => {
  const lead = await turn('anchi_spawn', { role: 'sysop', task: 'look', result: { why: 'text' } });
  expect(lead.result.output).toBeNull();
  const { task } = lead.result;
  store.setTaskResult(task, { why: 'old' });
  expect((await turn('anchi_task_status', { task }, lead.id)).result.output).toEqual({
    why: 'old',
  });
  const next = await turn('anchi_send_to_task', { task, message: 'again' }, lead.id);
  expect(next.result).toMatchObject({ task, output: null });
});

it('lets a reviewer comment on its pull request only', async () => {
  const made = await turn('anchi_spawn', { role: 'reviewer', task: 'x', pull_request: 'a/b#7' });
  expect(made.ok).toBe(true);
  expect(accessOf(starts.at(-1)!)).toEqual({ levels: { github: 'comment' }, commentOn: 'a/b#7' });
});

it('holds a task to its role as the file says now', async () => {
  const lead = await turn('anchi_spawn', { role: 'dev', task: 'x' });
  // Write needs no limit in the proxy.
  expect(accessOf(starts.at(-1)!)?.levels ?? {}).toEqual({});
  write('roles/dev.yaml', 'access: { github: read }\n');
  await turn('anchi_send_to_task', { task: lead.result.task, message: 'go on' }, lead.id);
  expect(accessOf(starts.at(-1)!)).toMatchObject({ levels: { github: 'read' } });
});

it('reviews on another runtime than the one that developed', async () => {
  write('roles/reviewer.yaml', 'differentRuntimeFrom: dev\n');
  const review = (lead: string, extra = {}) =>
    turn('anchi_spawn', { role: 'reviewer', task: 'x', pull_request: 'o/r#1', ...extra }, lead);
  // The fake runner's reply names pull request o/r#1.
  const codex = await turn('anchi_spawn', { role: 'dev', task: 'x', runtime: 'codex' });
  expect((await review(codex.id, { runtime: 'codex' })).error).toMatch(/another runtime than dev/);
  const made = await review(codex.id);
  expect(stepOf(made.result.task).role!.runtime).toBe('claude-code');
  const claude = await turn('anchi_spawn', { role: 'dev', task: 'x' });
  expect(stepOf((await review(claude.id)).result.task).role!.runtime).toBe('codex');
  // Both worked on it: nobody independent is left.
  await turn('anchi_spawn', { role: 'dev', task: 'x', runtime: 'codex' }, claude.id);
  expect((await review(claude.id)).error).toMatch(/codex/);
});

it('lists roles with what is wrong, and an agent of the same id hides one', async () => {
  write('roles/sysop.yaml', 'access: { github: everything }\n');
  write('agents/dev.yaml', 'runtime: codex\n');
  const { result } = await turn('anchi_list_roles', {});
  const by = Object.fromEntries(result.roles.map((r: { id: string }) => [r.id, r]));
  expect(by.reviewer).toMatchObject({ access: { github: 'comment' } });
  expect(by.reviewer.error).toBeUndefined();
  expect(by.sysop.error).toBeTruthy();
  expect(by.dev.error).toMatch(/an agent is named dev too/);
  expect((await turn('anchi_spawn', { role: 'dev', task: 'x' })).error).toMatch(/no role dev/);
});

it('keeps files only where an agent, a role or a conductor asks for it', async () => {
  write('roles/sysop.yaml', 'keepFiles: true\n');
  const keeps = async (args: object) =>
    hub.keepsFiles((await turn('anchi_spawn', { task: 'x', ...args })).result.task);
  expect(await keeps({ role: 'dev' })).toBe(false);
  expect(await keeps({ role: 'dev', keep_files: true })).toBe(true);
  expect(await keeps({ role: 'sysop' })).toBe(true);
  expect(hub.keepsFiles((await turn('anchi_list_roles', {})).id)).toBe(false);
  write('agents/lead.yaml', 'runtime: codex\nroles: [dev]\nkeepFiles: true\n');
  hub.reload();
  expect(hub.keepsFiles((await turn('anchi_list_roles', {})).id)).toBe(true);
});

it('starts a task again from its record when its files went with the sandbox', async () => {
  firstLine = '';
  files = { ...sandboxes, saved: () => false, discards: () => true };
  const say = async (text: string, id?: string) => {
    const task = id ? hub.sendTask(id, text) : hub.createTask('lead', text);
    await hub.wait(task.id);
    const last = store.events(task.id).findLast((e) => e.event.type === 'message')!.event;
    return { id: task.id, said: last.type === 'message' ? last.text : '' };
  };
  const { id, said } = await say('develop it');
  expect(said).toContain('resume=-');
  // In the same sandbox it goes on in its session.
  expect((await say('and this', id)).said).toMatch(/resume=thread-1: and this/);
  await hub.closeCell(id, 'idle');
  expect(execs.filter((a) => a[1] === 'scan')).toEqual([]);
  const again = (await say('fix the review', id)).said;
  expect(again).toMatch(/resume=-: You worked on this task before/);
  expect(again).toMatch(/<first-request>\ndevelop it\n<\/first-request>/);
  expect(again).toMatch(/<your-last-answer>\nturn 2 .*and this/);
  expect(again).toContain('The new message:\n\nfix the review');
  expect((await say('more', id)).said).toMatch(/resume=thread-1: more/);
  // A home that was saved comes back with its session, and is scanned.
  files = { ...sandboxes, saved: () => true, discards: () => false };
  await hub.closeCell(id, 'idle');
  expect(execs.filter((a) => a[1] === 'scan')).toHaveLength(1);
  expect((await say('last', id)).said).toMatch(/resume=thread-1: last/);
});

it('runs one role where the conductor says, and only where the user allows', async () => {
  const spawn = (args: object) => turn('anchi_spawn', { role: 'dev', task: 'x', ...args });
  // Without task sandboxes there is one place, and no choice.
  expect((await spawn({ place: 'remote' })).error).toMatch(/one place only/);
  expect(hub.placeOf((await spawn({})).result.task)).toBeUndefined();
  files = { ...sandboxes, saved: () => false, discards: () => true };
  expect((await spawn({ place: 'remote' })).error).toMatch(/only local here/);
  expect((await spawn({ place: 'moon' })).error).toMatch(/invalid arguments/);
  files = { ...files, places: () => ['local', 'remote'], defaultPlace: () => 'remote' };
  expect((await turn('anchi_list_roles', {})).result.roles[0]).toMatchObject({
    place: 'remote',
    places: ['local', 'remote'],
  });
  const far = await spawn({});
  expect(hub.placeOf(far.result.task)).toBe('remote');
  const near = (await spawn({ place: 'local' })).result.task;
  expect(hub.placeOf(near)).toBe('local');
  const notes = store.events(far.id).map((e) => e.event);
  expect(notes).toContainEqual({
    type: 'notice',
    text: expect.stringMatching(/from the role dev, on \S+, on a remote machine$/),
  });
  // A task stays where it was made, whatever the default is later.
  files = { ...files, defaultPlace: () => 'local' };
  await turn('anchi_send_to_task', { task: far.result.task, text: 'more' }, far.id);
  expect(hub.placeOf(far.result.task)).toBe('remote');
});

it('says which tasks are remote and whose sandbox is still there', async () => {
  const { result } = await turn('anchi_spawn', { role: 'dev', task: 'x' });
  files = {
    ...sandboxes,
    saved: () => false,
    discards: () => true,
    remote: (task) => task === result.task,
    kept: () => [result.task, 't-gone'],
  };
  const of = (id: string) => hub.summaries().find((a) => a.id === id);
  expect(of('dev')).toMatchObject({
    role: true,
    remoteTasks: [result.task],
    kept: [result.task],
  });
  expect(of('lead')).not.toHaveProperty('remoteTasks');
  expect(of('lead')).not.toHaveProperty('kept');
});

it('says where a task runs, whether its files stay, and when a reply starts over', async () => {
  const { result, id } = await turn('anchi_spawn', { role: 'dev', task: 'x' });
  expect(hub.sandboxOf(result.task)).toBeNull();
  const gone = { ...sandboxes, discards: () => true, saved: () => false };
  files = { ...gone, remote: (task) => task === result.task };
  expect(hub.sandboxOf(result.task)).toMatchObject({ place: 'remote', keepsFiles: false });
  expect(hub.sandboxOf(id)?.place).toBe('local');
  await hub.closeCell(result.task, 'idle timeout');
  expect(hub.sandboxOf(result.task)?.emptied).toBe(true);
  files = { ...gone, saved: () => true };
  expect(hub.sandboxOf(result.task)?.emptied).toBe(false);
  store.setPeer(result.task, {
    kind: 'execution',
    root: { node: 'a'.repeat(32), task: id },
    parent: null,
    lineage: [`${'a'.repeat(32)}/lead/${'b'.repeat(16)}`],
  });
  expect(hub.sandboxOf(result.task)?.emptied).toBe(false);
  expect(() => hub.sandboxOf('t-none')).toThrow(/not found|unknown/);
});
