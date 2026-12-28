import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { homeLayout } from '@anchi/core';
import type { TaskRow } from '@anchi/protocol';
import { Hub } from '../src/hub.ts';
import { Guest, type ExecResult, type GuestTransport } from '../src/guest.ts';
import { Store } from '../src/store.ts';
import { spawn } from 'node:child_process';
import { type PullRequestCheck, WorkflowRuns } from '../src/workflows.ts';

const RUNNER = join(import.meta.dirname, 'fixtures/fake-runner.mjs');
const HEAD = 'a'.repeat(40);
// The fake runner does what its input says: "call <tool> <json>" is an agent using a tool.
const FILE = `
input: { dev: { required: true }, review: { required: true } }
vars: { pr: null, head: null }
start: [{ goto: developing }]
states:
  developing:
    run:
      agent: dev
      access: { github: write, linear: ask }
      prompt: "{{vars.dev}}"
      result: { pr: pull-request }
    next:
      - { when: "!result.ok", ask: "dev: {{result.error}}" }
      - { set: { pr: "{{result.pr}}" }, goto: reviewing }
  reviewing:
    run:
      agent: reviewer
      access: { github: comment }
      pullRequest: vars.pr
      prompt: "{{vars.review}}"
      result: { verdict: [approve, request_changes], commit: commit }
    next:
      - { when: "result.ok && result.verdict == 'approve'", set: { head: "{{result.commit}}" }, goto: gate }
      - { ask: "no approval" }
  gate:
    check: { pullRequest: vars.pr, protected: [".github/"] }
    next:
      - { when: "!result.ok", ask: "{{result.error}}" }
      - { when: "result.head != vars.head", goto: reviewing }
      - { when: "result.protected", ask: "protected: {{result.protected}}" }
      - { when: "result.checks == 'success'", done: "ready" }
      - { fail: "checks {{result.checks}}" }
`;

let root: string;
let store: Store;
let hub: Hub;
let runs: WorkflowRuns;
let starts: string[][];
let facts: Partial<PullRequestCheck>[];
/** Why steps with linear access cannot work now. */
let noLogin: string | null;

class Transport implements GuestTransport {
  spawn(args: string[]) {
    starts.push(args);
    return spawn(process.execPath, [RUNNER], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, FAKE_FIRST_LINE: '1' },
    });
  }
  async exec(args: string[]): Promise<ExecResult> {
    const value =
      args[0] === 'anchi-image'
        ? { present: true }
        : { clean: true, findings: [], files: 0, rows: [] };
    return { code: 0, stdout: JSON.stringify(value), stderr: '' };
  }
}

function boot() {
  store = new Store(join(root, 'anchi.db'));
  hub = new Hub({
    layout: homeLayout(root),
    store,
    guest: new Guest(new Transport()),
    submitResult: (id, result) => runs.submit(id, result),
  });
  runs = new WorkflowRuns({
    layout: homeLayout(root),
    store,
    createTask: (agent, text, step) => hub.createTask(agent, text, 'workflow', step),
    sendTask: (id, text, step) => {
      store.setTaskStep(id, step);
      return hub.sendTask(id, text);
    },
    retryTask: (id) => hub.retryTask(id),
    cancelTask: (id) => hub.cancelTask(id),
    releaseTask: (id) => hub.releaseCell(id),
    wait: (id) => hub.wait(id),
    pullRequest: async () => {
      const next = facts.length > 1 ? facts.shift()! : facts[0]!;
      if (!next.head) throw new Error('GITHUB_UNREACHABLE');
      return {
        repo: 'a/b',
        base: 'main',
        state: 'open',
        draft: false,
        checks: 'success',
        protected: [],
        ...next,
      } as PullRequestCheck;
    },
    unavailable: (access) => ('linear' in access ? noLogin : null),
    changed: () => {},
    log: () => {},
    pollMs: 5,
  });
}
async function halt() {
  runs.stop();
  await hub.shutdown();
  store.close();
}
const submit = (result: object) => `call anchi_submit_result ${JSON.stringify({ result })}`;
const DEV = submit({ pr: 'a/b#7' });
const APPROVE = submit({ verdict: 'approve', commit: HEAD });
const ended = async (id: string) => {
  await vi.waitFor(() => expect(runs.get(id).status).not.toBe('running'), 15_000);
  return runs.get(id);
};
const accessOf = (args: string[]) =>
  args[14] ? JSON.parse(Buffer.from(args[14], 'base64url').toString()) : undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'anchi-wf-'));
  for (const d of ['agents', 'workflows']) mkdirSync(join(root, d));
  // The agents' own grants are wider than any step's.
  writeFileSync(
    join(root, 'agents/dev.yaml'),
    'runtime: codex\nconnectors: [github, aws]\ndelegates: [reviewer]\nhighRisk: { disable: [github-merge] }\n',
  );
  writeFileSync(join(root, 'agents/reviewer.yaml'), 'runtime: codex\nconnectors: [github, aws]\n');
  writeFileSync(join(root, 'workflows/ship.yaml'), FILE);
  starts = [];
  facts = [{ head: HEAD }];
  noLogin = null;
  boot();
});
afterEach(halt);

it('takes a change from development through review to the check, each with its own access', async () => {
  facts = [{ head: HEAD, checks: 'pending' }, {}, { head: HEAD }];
  const run = runs.start('ship', { dev: DEV, review: APPROVE });
  expect(await ended(run.id)).toMatchObject({
    status: 'completed',
    reason: 'ready',
    vars: { pr: 'a/b#7' },
  });
  expect(runs.get(run.id).steps.map((s) => s.state)).toEqual(['developing', 'reviewing', 'gate']);
  const [dev, review] = starts;
  // Connectors, held writes and high-risk exceptions are the step's, never the agent file's.
  expect([dev![6], dev![9], dev![12], accessOf(dev!)]).toEqual([
    'github,linear',
    'linear',
    undefined,
    undefined,
  ]);
  expect([review![6], accessOf(review!)]).toEqual([
    'github',
    { levels: { github: 'comment' }, commentOn: 'a/b#7' },
  ]);
});

it('closes the cells of a run that ended, and keeps those of one that waits for the user', async () => {
  const cells = () => (hub as unknown as { cells: Map<string, unknown> }).cells.size;
  facts = [{ head: HEAD, protected: ['.github/ci.yml'] }];
  const waiting = await ended(runs.start('ship', { dev: DEV, review: APPROVE }).id);
  expect([waiting.status, cells()]).toEqual(['needs-you', 2]);
  facts = [{ head: HEAD }];
  expect((await ended(runs.resume(waiting.id, 'gate').id)).status).toBe('completed');
  await vi.waitFor(() => expect(cells()).toBe(0));
  // Also when its last step was an agent's turn.
  writeFileSync(
    join(root, 'workflows/one.yaml'),
    'start: [{ goto: a }]\nstates: { a: { run: { agent: dev, prompt: hi }, next: [{ done: ok }] } }\n',
  );
  expect((await ended(runs.start('one', {}).id)).status).toBe('completed');
  await vi.waitFor(() => expect(cells()).toBe(0));
});

it('reviews again when the head moved, and stops at protected files or a missing answer', async () => {
  facts = [{ head: 'b'.repeat(40) }, { head: HEAD, protected: ['.github/ci.yml'] }];
  const run = await ended(runs.start('ship', { dev: DEV, review: APPROVE }).id);
  expect(run).toMatchObject({ status: 'needs-you', reason: 'protected: [".github/ci.yml"]' });
  expect(run.steps.map((s) => s.state)).toEqual([
    'developing',
    'reviewing',
    'gate',
    'reviewing',
    'gate',
  ]);
  facts = [{}];
  expect(await ended(runs.resume(run.id).id)).toMatchObject({
    status: 'needs-you',
    reason: 'GITHUB_UNREACHABLE',
  });
});

it('believes only what was handed in: words and malformed results do not approve', async () => {
  const run = await ended(runs.start('ship', { dev: DEV, review: 'VERDICT: approve' }).id);
  expect(run).toMatchObject({ status: 'needs-you', reason: 'no approval', state: 'reviewing' });
  const task = run.steps.at(-1)!.task!;
  // Asked once more in the same task before giving up.
  expect(store.events(task).filter((e) => e.event.type === 'input')).toHaveLength(2);
  const bad = submit({ verdict: 'approve', commit: 'main' });
  expect((await ended(runs.start('ship', { dev: DEV, review: bad }).id)).reason).toBe(
    'no approval',
  );
  // A task no run waits for cannot hand anything in.
  expect(() => runs.submit(task, { verdict: 'approve', commit: HEAD })).toThrow(
    'no workflow waits',
  );
});

it('gives a step no way to delegate, and an ordinary task no result to hand in', async () => {
  const run = await ended(
    runs.start('ship', {
      dev: 'call anchi_delegate_task {"agent":"reviewer","task":"x"}',
      review: APPROVE,
    }).id,
  );
  expect(run.status).toBe('needs-you');
  const reply = store.getTask(run.steps[0]!.task!)!;
  const said = store
    .events(reply.id)
    .map((e) => JSON.stringify(e.event))
    .join('\n');
  expect(said).toContain('unknown tool anchi_delegate_task');
  const plain = await hub.wait(hub.createTask('dev', APPROVE).id);
  expect(plain.result).toContain('unknown tool anchi_submit_result');
});

it('goes on after a daemon restart, without starting the step twice', async () => {
  const id = runs.start('ship', { dev: 'hang', review: APPROVE }).id;
  const task = runs.get(id).steps[0]!.task!;
  await vi.waitFor(() => expect(store.getTask(task)!.status).toBe('running'), 10_000);
  await vi.waitFor(() => expect(hub.liveTasks()).toContain(task));
  await halt();
  boot();
  hub.recoverInterrupted();
  runs.recoverAll();
  const again: TaskRow = store.getTask(task)!;
  expect(['queued', 'running']).toContain(again.status);
  expect(runs.get(id)).toMatchObject({ status: 'running', state: 'developing' });
  expect(runs.get(id).steps).toHaveLength(1);
  expect(store.listTasks()).toHaveLength(1);
  expect(runs.cancel(id).status).toBe('cancelled');
  expect((await hub.wait(task)).status).toBe('cancelled');
  expect(runs.get(id).status).toBe('cancelled');
});

it('stops when the user cancels its task, and resumes where asked', async () => {
  const id = runs.start('ship', { dev: 'hang', review: APPROVE }).id;
  const task = runs.get(id).steps[0]!.task!;
  await vi.waitFor(() => expect(hub.liveTasks()).toContain(task), 10_000);
  hub.cancelTask(task);
  expect((await ended(id)).reason).toContain('was cancelled');
  expect(() => runs.resume(id, 'nowhere')).toThrow('not a step');
  // There is no pull request yet, so a reviewer would have nothing it may comment on.
  expect(runs.resume(id, 'reviewing')).toMatchObject({ status: 'needs-you' });
  expect(() => hub.retryTask(task, true)).toThrow('resume its run');
});

it('starts no step whose login has ended, and starts it once the login works', async () => {
  noLogin = 'log in again';
  const { id, status, reason, steps } = runs.start('ship', { dev: DEV, review: APPROVE });
  expect([status, reason, steps]).toEqual(['needs-you', 'log in again', []]);
  // Still not working: it keeps waiting, also when the user resumes it.
  runs.loginRestored();
  expect(runs.resume(id)).toMatchObject({ status: 'needs-you', steps: [] });
  expect(starts).toEqual([]);
  noLogin = null;
  await halt();
  boot();
  runs.loginRestored();
  expect(await ended(id)).toMatchObject({ status: 'completed' });
});

it('interrupts a step whose login ends, and goes on in the same task', async () => {
  const id = runs.start('ship', { dev: 'hang', review: APPROVE }).id;
  const task = runs.get(id).steps[0]!.task!;
  await vi.waitFor(() => expect(hub.liveTasks()).toContain(task), 10_000);
  expect(runs.loginNeeded('t-0123456789', 'x')).toBe(false);
  expect(runs.loginNeeded(task, 'log in again')).toBe(true);
  expect(runs.loginNeeded(task, 'log in again')).toBe(false);
  expect(runs.get(id)).toMatchObject({ status: 'needs-you', reason: 'log in again' });
  // At once, while the turn is still ending, and twice.
  runs.loginRestored();
  runs.loginRestored();
  await vi.waitFor(() => expect(runs.get(id).reason).toMatch(/^dev: /), 15_000);
  expect(store.events(task).some((e) => JSON.stringify(e).includes('user has renewed it'))).toBe(
    true,
  );
  expect(runs.get(id).steps.filter((s) => s.state === 'developing').length).toBe(1);
});

it('leaves a run the user cancelled or resumed alone when the login works again', async () => {
  noLogin = 'log in again';
  const cancelled = runs.start('ship', { dev: DEV, review: APPROVE }).id;
  runs.cancel(cancelled);
  noLogin = null;
  runs.loginRestored();
  expect(runs.get(cancelled)).toMatchObject({ status: 'cancelled', steps: [] });
});

it('refuses a broken workflow, unknown input and unknown runs', () => {
  writeFileSync(join(root, 'workflows/bad.yaml'), 'start: [{ goto: x }]\nstates: {}\n');
  expect(runs.list().find((w) => w.id === 'bad')!.error).toContain('no state "x"');
  expect(() => runs.start('bad', {})).toThrow('no state');
  expect(() => runs.start('../agents/dev', {})).toThrow('not found');
  expect(() => runs.start('ship', { dev: 'x', review: 'y', pr: 'a/b#1' })).toThrow('unknown input');
  expect(() => runs.get('w-0000000000')).toThrow('no workflow run');
  expect(runs.runs()).toEqual([]);
});
