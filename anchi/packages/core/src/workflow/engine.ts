import type { WorkflowDefinition, WorkflowStep, WorkflowTransition } from './schema.ts';
import { evaluateExpr, fill, holds, type Scope } from './expr.ts';

/**
 * What a workflow does next, as pure functions of its definition and a run's saved state. The
 * daemon starts the tasks and stores the runs; nothing of a run lives only in memory, so a
 * restart goes on where it stopped.
 */
export type WorkflowVars = Record<string, unknown>;

export type Decision =
  /** Work to do: its result comes back through `advance`. */
  | { kind: 'step'; state: string; step: WorkflowStep; vars: WorkflowVars; path: string[] }
  | {
      kind: 'end';
      outcome: 'completed' | 'failed' | 'needs-you';
      reason: string;
      vars: WorkflowVars;
      path: string[];
    };

export class WorkflowError extends Error {}

/** States that only decide may not go round for ever without any work done. */
const MAX_HOPS = 32;

const scopeOf = (def: WorkflowDefinition, vars: WorkflowVars, result: unknown = null): Scope => ({
  vars,
  limits: def.limits,
  result,
});

function assign(set: Record<string, unknown> | undefined, scope: Scope): WorkflowVars {
  // All from the values before: the order of keys in a file must not matter.
  const vars = { ...(scope.vars as WorkflowVars) };
  for (const [name, value] of Object.entries(set ?? {})) vars[name] = fill(value, scope);
  return vars;
}

function follow(
  def: WorkflowDefinition,
  transitions: WorkflowTransition[],
  vars: WorkflowVars,
  result: unknown,
  path: string[],
): Decision {
  if (path.length > MAX_HOPS)
    throw new WorkflowError(`${MAX_HOPS} states in a row without any work: ${path.slice(-3)}`);
  const scope = scopeOf(def, vars, result);
  const taken = transitions.find((t) => t.when === undefined || holds(t.when, scope));
  if (!taken) throw new WorkflowError(`no transition applies after ${path.at(-1) ?? 'the start'}`);
  const next = assign(taken.set, scope);
  const end = (outcome: 'completed' | 'failed' | 'needs-you', reason: string): Decision => ({
    kind: 'end',
    outcome,
    reason: String(fill(reason, scopeOf(def, next, result))).slice(0, 500),
    vars: next,
    path,
  });
  if (taken.fail !== undefined) return end('failed', taken.fail);
  if (taken.ask !== undefined) return end('needs-you', taken.ask);
  if (taken.done !== undefined) return end('completed', taken.done);
  const name = taken.goto!;
  const state = def.states[name]!;
  const walked = [...path, name];
  if (state.run || state.check)
    return { kind: 'step', state: name, step: state, vars: next, path: walked };
  return follow(def, state.next, assign(state.set, scopeOf(def, next)), null, walked);
}

export function startRun(def: WorkflowDefinition, input: Record<string, string>): Decision {
  const vars: WorkflowVars = { ...def.vars };
  for (const name of Object.keys(input))
    if (!Object.hasOwn(def.input, name)) throw new WorkflowError(`unknown input "${name}"`);
  for (const [name, spec] of Object.entries(def.input)) {
    const value = input[name]?.trim() || spec.default;
    if (value === undefined && spec.required) throw new WorkflowError(`input "${name}" is needed`);
    vars[name] = value ?? null;
  }
  return follow(def, def.start, vars, null, []);
}

/** After the work of `state` ended: `result.ok` is false when it did not give a valid result. */
export function advance(
  def: WorkflowDefinition,
  state: string,
  vars: WorkflowVars,
  result: Record<string, unknown> & { ok: boolean },
): Decision {
  const from = def.states[state];
  if (!from || !(from.run || from.check)) throw new WorkflowError(`${state} waits for no result`);
  return follow(def, from.next, assign(from.set, scopeOf(def, vars, result)), result, []);
}

export function fillStep(def: WorkflowDefinition, vars: WorkflowVars, template: string): string {
  return String(fill(template, scopeOf(def, vars)) ?? '');
}

export const readVar = (vars: WorkflowVars, expr: string): unknown => evaluateExpr(expr, { vars });
