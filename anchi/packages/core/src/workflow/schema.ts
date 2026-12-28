import { z } from 'zod';
import {
  connectorSchema,
  HOST_SERVICE_CONNECTORS,
  idSchema,
  PROXY_CONNECTORS,
} from '../config/schema.ts';
import { exprPaths, templateExprs } from './expr.ts';

const name = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_]{0,39}$/, 'use a letter, then letters, digits or "_"');
const text = z.string().max(20_000);
const expr = z.string().min(1).max(500);
const scalar = z.union([z.string().max(2000), z.number(), z.boolean(), z.null()]);

/**
 * What a step's task may do with a connector: only what is listed here, whatever the agent's
 * own file grants. `ask` holds each write for the user; `comment` is GitHub's, on one pull request.
 */
export const stepAccessSchema = z.partialRecord(
  connectorSchema,
  z.enum(['read', 'comment', 'ask', 'write']),
);

/** Why a connector cannot have the level, or undefined. */
export function accessIssue(connector: string, level: string): string | undefined {
  if (level !== 'read' && level !== 'comment') return undefined;
  if (![...PROXY_CONNECTORS, ...HOST_SERVICE_CONNECTORS].includes(connector as never))
    return 'only ask and write are enforced for it';
  return level === 'comment' && connector !== 'github' ? 'comment is for github' : undefined;
}

/** What an agent must hand in. Everything else it says is for people. */
export const resultSpecSchema = z.record(
  name,
  z.union([
    z.enum(['text', 'number', 'boolean', 'commit', 'pull-request']),
    z.array(z.string().min(1).max(100)).min(1).max(20),
  ]),
);

const runSchema = z.strictObject({
  agent: idSchema,
  access: stepAccessSchema.default({}),
  prompt: text.min(1),
  /** Goes on in the task an earlier state started, with its files and conversation. */
  continue: name.optional(),
  /** The pull request `comment` is for, as `owner/repo#number`. */
  pullRequest: expr.optional(),
  result: resultSpecSchema.default({}),
});

const transitionSchema = z
  .strictObject({
    when: expr.optional(),
    set: z.record(name, scalar).optional(),
    goto: name.optional(),
    done: text.optional(),
    fail: text.optional(),
    ask: text.optional(),
  })
  .refine(
    (t) => [t.goto, t.done, t.fail, t.ask].filter((v) => v !== undefined).length === 1,
    'needs exactly one of goto, done, fail or ask',
  );

const stateSchema = z.strictObject({
  run: runSchema.optional(),
  /** Facts about a pull request read by Anchi itself, not reported by an agent. */
  check: z
    .strictObject({
      pullRequest: expr,
      /** Files whose change is reported in `result.protected`: paths, or folders ending in "/". */
      protected: z.array(z.string().min(1).max(300)).max(200).default([]),
      /** How long to wait for the checks to finish. */
      minutes: z.number().int().min(0).max(1440).default(60),
    })
    .optional(),
  set: z.record(name, scalar).optional(),
  next: z.array(transitionSchema).min(1).max(20),
});

export const workflowSchema = z
  .strictObject({
    description: z.string().max(500).default(''),
    input: z
      .record(
        name,
        z.strictObject({ required: z.boolean().default(false), default: text.optional() }),
      )
      .default({}),
    vars: z.record(name, scalar).default({}),
    limits: z.record(name, z.number()).default({}),
    start: z.array(transitionSchema).min(1).max(20),
    states: z.record(name, stateSchema),
  })
  .superRefine((def, ctx) => {
    const issue = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: 'custom', path, message });
    const known = new Set([...Object.keys(def.input), ...Object.keys(def.vars)]);
    const transitions = [def.start, ...Object.values(def.states).map((s) => s.next)].flat();
    const sets = [...transitions, ...Object.values(def.states)].flatMap((s) =>
      Object.keys(s.set ?? {}),
    );
    for (const n of sets) known.add(n);

    const checkExpr = (path: (string | number)[], source: string, result: boolean) => {
      let paths: string[][];
      try {
        paths = exprPaths(source);
      } catch (err) {
        return issue(path, (err as Error).message);
      }
      for (const p of paths) {
        const [root, key] = p;
        if (root === 'vars' && key !== undefined && known.has(key)) continue;
        if (root === 'limits' && key !== undefined && Object.hasOwn(def.limits, key)) continue;
        if (root === 'result' && result) continue;
        issue(path, `unknown name ${p.join('.')}`);
      }
    };
    const checkText = (path: (string | number)[], value: unknown, result: boolean) => {
      if (typeof value !== 'string') return;
      for (const source of templateExprs(value)) checkExpr(path, source, result);
    };
    const checkNext = (path: (string | number)[], list: typeof def.start, result: boolean) =>
      list.forEach((t, i) => {
        const at = [...path, i];
        if (t.when !== undefined) checkExpr([...at, 'when'], t.when, result);
        for (const [k, v] of Object.entries(t.set ?? {})) checkText([...at, 'set', k], v, result);
        for (const k of ['done', 'fail', 'ask'] as const) checkText([...at, k], t[k], result);
        if (t.goto !== undefined && !Object.hasOwn(def.states, t.goto))
          issue([...at, 'goto'], `no state "${t.goto}"`);
      });

    checkNext(['start'], def.start, false);
    for (const [id, state] of Object.entries(def.states)) {
      const at = ['states', id];
      if (state.run && state.check) issue(at, 'has both run and check');
      const works = Boolean(state.run || state.check);
      for (const [k, v] of Object.entries(state.set ?? {})) checkText([...at, 'set', k], v, works);
      checkNext([...at, 'next'], state.next, works);
      if (state.check) checkExpr([...at, 'check', 'pullRequest'], state.check.pullRequest, false);
      const run = state.run;
      if (!run) continue;
      checkText([...at, 'run', 'prompt'], run.prompt, false);
      if (run.pullRequest) checkExpr([...at, 'run', 'pullRequest'], run.pullRequest, false);
      if (Object.hasOwn(run.result, 'ok'))
        issue([...at, 'run', 'result', 'ok'], '"ok" is reserved');
      for (const [connector, level] of Object.entries(run.access)) {
        const problem = accessIssue(connector, level);
        if (problem) issue([...at, 'run', 'access', connector], problem);
        else if (level === 'comment' && !run.pullRequest)
          issue([...at, 'run'], 'comment needs pullRequest');
      }
      if (run.continue === undefined) continue;
      const earlier = Object.hasOwn(def.states, run.continue)
        ? def.states[run.continue]!.run
        : undefined;
      if (!earlier)
        issue([...at, 'run', 'continue'], `no state "${run.continue}" that runs an agent`);
      // The task's sandbox keeps what it was given: it must not change under the same session.
      else if (
        earlier.agent !== run.agent ||
        JSON.stringify(Object.entries(earlier.access).sort()) !==
          JSON.stringify(Object.entries(run.access).sort())
      )
        issue([...at, 'run', 'continue'], `needs the agent and access of "${run.continue}"`);
    }
  });

export type WorkflowDefinition = z.infer<typeof workflowSchema>;
export type WorkflowState = WorkflowDefinition['states'][string];
export type WorkflowStep = Pick<WorkflowState, 'run' | 'check'>;
export type WorkflowRunStep = NonNullable<WorkflowState['run']>;
export type WorkflowTransition = WorkflowDefinition['start'][number];
export type StepAccess = z.infer<typeof stepAccessSchema>;

const COMMIT = /^[0-9a-f]{40}$/;
export const PULL_REQUEST_REF = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}#[1-9]\d{0,9}$/;

/** An agent's result checked against what its step asks for: the values, or what is wrong. */
export function checkResult(
  spec: WorkflowRunStep['result'],
  given: unknown,
): { values: Record<string, unknown> } | { error: string } {
  if (!given || typeof given !== 'object' || Array.isArray(given))
    return { error: 'the result must be an object' };
  const extra = Object.keys(given).find((k) => !Object.hasOwn(spec, k));
  if (extra !== undefined) return { error: `unknown field ${JSON.stringify(extra.slice(0, 40))}` };
  const values: Record<string, unknown> = {};
  for (const [field, type] of Object.entries(spec)) {
    const v = Object.hasOwn(given, field) ? (given as Record<string, unknown>)[field] : undefined;
    const bad = (want: string) => ({ error: `${field} must be ${want}` });
    if (Array.isArray(type)) {
      if (typeof v !== 'string' || !type.includes(v)) return bad(`one of ${type.join(', ')}`);
    } else if (type === 'text') {
      if (typeof v !== 'string' || v.length > 20_000)
        return bad('text of at most 20000 characters');
    } else if (type === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v)) return bad('a number');
    } else if (type === 'boolean') {
      if (typeof v !== 'boolean') return bad('true or false');
    } else if (type === 'commit') {
      if (typeof v !== 'string' || !COMMIT.test(v)) return bad('a full 40-character commit SHA');
    } else if (typeof v !== 'string' || !PULL_REQUEST_REF.test(v)) return bad('owner/repo#number');
    values[field] = v;
  }
  return { values };
}
