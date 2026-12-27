import { describe, expect, it } from 'vitest';
import { parseYamlAs } from '../src/config/loader.ts';
import { advance, startRun } from '../src/workflow/engine.ts';
import { evaluateExpr, fill, parseExpr } from '../src/workflow/expr.ts';
import { checkResult, workflowSchema } from '../src/workflow/schema.ts';

const FILE = `
input: { request: { required: true } }
vars: { pr: null, head: null, rounds: 0, notes: null }
limits: { rounds: 2 }
start: [{ goto: developing }]
states:
  developing:
    run:
      agent: dev
      access: { github: write }
      prompt: "Do {{vars.request}}"
      result: { pr: pull-request }
    next:
      - { when: "!result.ok", ask: "no pull request" }
      - { set: { pr: "{{result.pr}}" }, goto: reviewing }
  reviewing:
    run:
      agent: reviewer
      access: { github: comment }
      pullRequest: vars.pr
      prompt: "Review {{vars.pr}}"
      result: { verdict: [approve, request_changes], commit: commit, notes: text }
    set: { head: "{{result.commit}}", notes: "{{result.notes}}" }
    next:
      - { when: "!result.ok", ask: "no verdict" }
      - { when: "result.verdict == 'approve'", done: "{{vars.pr}} approved at {{vars.head}}" }
      - { goto: changes }
  changes:
    set: { rounds: "{{vars.rounds + 1}}" }
    next:
      - { when: "vars.rounds > limits.rounds", ask: "still open after {{limits.rounds}} rounds" }
      - { goto: revising }
  revising:
    run:
      agent: dev
      access: { github: write }
      continue: developing
      prompt: "Fix {{vars.notes}}"
    next:
      - { when: "!result.ok", fail: "stopped" }
      - { goto: reviewing }
`;
const parse = (yaml: string) => parseYamlAs(yaml, workflowSchema);
const def = parse(FILE);

it('goes round review and revision, and stops at the limit', () => {
  let d = startRun(def, { request: 'x' });
  expect(d).toMatchObject({ kind: 'step', state: 'developing' });
  d = advance(def, 'developing', d.vars, { ok: true, pr: 'a/b#1' });
  for (let round = 1; round <= 2; round++) {
    expect(d).toMatchObject({ kind: 'step', state: 'reviewing', vars: { pr: 'a/b#1' } });
    d = advance(def, 'reviewing', d.vars, { ok: true, verdict: 'request_changes', notes: 'n' });
    expect(d).toMatchObject({ kind: 'step', state: 'revising', vars: { rounds: round } });
    d = advance(def, 'revising', d.vars, { ok: true });
  }
  const last = advance(def, 'reviewing', d.vars, { ok: true, verdict: 'request_changes' });
  expect(last).toMatchObject({ kind: 'end', outcome: 'needs-you' });
  expect(
    advance(def, 'reviewing', d.vars, { ok: true, verdict: 'approve', commit: 'c' }),
  ).toMatchObject({ kind: 'end', outcome: 'completed', reason: 'a/b#1 approved at c' });
  expect(advance(def, 'reviewing', d.vars, { ok: false })).toMatchObject({ outcome: 'needs-you' });
});

it('holds Slack to a level, and refuses one that is not enforced', () => {
  const access = (value: string) => () =>
    parse(FILE.replace('access: { github: comment }', `access: { github: comment, ${value} }`));
  expect(access('slack: read')).not.toThrow();
  expect(access('slack: ask')).not.toThrow();
  expect(access('slack: comment')).toThrow('comment is for github');
  expect(access('notion: read')).toThrow('only ask and write are enforced');
});

it('needs its input, and no other', () => {
  expect(() => startRun(def, {})).toThrow('"request" is needed');
  expect(() => startRun(def, { request: 'x', pr: 'a/b#2' })).toThrow('unknown input');
});

it('stops states that go round without work', () => {
  const loop = parse('start: [{ goto: a }]\nstates: { a: { next: [{ goto: a }] } }');
  expect(() => startRun(loop, {})).toThrow('without any work');
});

describe('a workflow file', () => {
  const refused = (from: string, to: string, message: string) => {
    expect(FILE).toContain(from);
    expect(() => parse(FILE.replace(from, to))).toThrow(message);
  };
  it('is checked before it runs', () => {
    refused('goto: revising', 'goto: nowhere', 'no state "nowhere"');
    refused('Fix {{vars.notes}}', 'Fix {{vars.note}}', 'unknown name vars.note');
    refused('Do {{vars.request}}', 'Do {{result.pr}}', 'unknown name result.pr');
    refused('goto: revising', 'goto: revising, fail: x', 'exactly one of');
    refused('      pullRequest: vars.pr\n', '', 'comment needs pullRequest');
  });
  it('cannot give a continued task more than it started with', () => {
    refused(
      'access: { github: write }\n      continue',
      'access: { github: write, aws: write }\n      continue',
      'needs the agent and access of "developing"',
    );
  });
});

describe('expressions', () => {
  it('follow the usual precedence', () => {
    expect(evaluateExpr('1 + 2 * 3 == 7 && !(false || null)', {})).toBe(true);
    expect(evaluateExpr("vars.a ?? 'b'", { vars: {} })).toBe('b');
    expect(evaluateExpr('10 - 3 - 2', {})).toBe(5);
    for (const bad of ['1 +', 'a(', 'a[0]', '1 2', "'x"]) expect(() => parseExpr(bad)).toThrow();
  });
  it('reach own values only, and never read a result as a template', () => {
    expect(evaluateExpr('result.constructor.name', { result: {} })).toBeNull();
    expect(evaluateExpr('result.__proto__', { result: {} })).toBeNull();
    const scope = { result: { t: '{{vars.secret}}' }, vars: { secret: 's' } };
    expect(fill('{{result.t}}', scope)).toBe('{{vars.secret}}');
    expect(fill('x {{result.t}}', scope)).toBe('x {{vars.secret}}');
    expect(fill(' {{1 + 1}} ', scope)).toBe(2);
    expect(fill('{{1}}{{2}} {{ open', scope)).toBe('12 {{ open');
    const start = performance.now();
    fill('{{'.repeat(200_000), scope);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

it('takes a result only as its step describes it', () => {
  const spec = def.states.reviewing!.run!.result;
  const good = { verdict: 'approve', commit: 'a'.repeat(40), notes: '' };
  expect(checkResult(spec, good)).toEqual({ values: good });
  for (const bad of [
    null,
    [],
    { ...good, verdict: 'merge' },
    { ...good, commit: 'abc1234' },
    { ...good, ok: true },
    { verdict: 'approve', commit: good.commit },
    { ...good, notes: 'x'.repeat(20_001) },
  ])
    expect(checkResult(spec, bad)).toHaveProperty('error');
});
