/**
 * The expressions of workflow files: paths (`vars.prUrl`), comparison, `&&`, `||`, `!`, `??`,
 * arithmetic and lists. No calls and no indexing: what this cannot say is a step for an agent,
 * not a new built-in. After agent-fleet's composition layer (Apache-2.0, the same author).
 */
export class ExprError extends Error {}

export type Scope = Record<string, unknown>;

type Node =
  | { t: 'lit'; v: unknown }
  | { t: 'path'; p: string[] }
  | { t: 'list'; items: Node[] }
  | { t: 'unary'; op: string; e: Node }
  | { t: 'bin'; op: string; l: Node; r: Node };

const TOKEN =
  /\s*(?:(\d+(?:\.\d+)?)|('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")|([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)|(&&|\|\||\?\?|==|!=|>=|<=|[><!+\-*/()[\],]))/y;
const BINDING: Record<string, number> = {
  '||': 1,
  '&&': 2,
  '??': 3,
  '==': 4,
  '!=': 4,
  '<': 5,
  '>': 5,
  '<=': 5,
  '>=': 5,
  '+': 6,
  '-': 6,
  '*': 7,
  '/': 7,
};
const WORDS: Record<string, unknown> = { true: true, false: false, null: null };

export function parseExpr(source: string): Node {
  const tokens: { kind: 'num' | 'str' | 'path' | 'op' | 'end'; v: string }[] = [];
  TOKEN.lastIndex = 0;
  const text = source.trimEnd();
  while (TOKEN.lastIndex < text.length) {
    const at = TOKEN.lastIndex;
    const m = TOKEN.exec(text);
    if (!m) throw new ExprError(`unexpected "${text.slice(at, at + 10)}" in: ${source}`);
    if (m[1] !== undefined) tokens.push({ kind: 'num', v: m[1] });
    else if (m[2] !== undefined)
      tokens.push({ kind: 'str', v: m[2].slice(1, -1).replace(/\\(.)/gs, '$1') });
    else if (m[3] !== undefined) tokens.push({ kind: 'path', v: m[3] });
    else tokens.push({ kind: 'op', v: m[4]! });
  }
  tokens.push({ kind: 'end', v: 'the end' });
  let i = 0;
  const isOp = (v: string) => tokens[i]!.kind === 'op' && tokens[i]!.v === v;
  const expect = (v: string) => {
    if (!isOp(v)) throw new ExprError(`expected "${v}" before ${tokens[i]!.v} in: ${source}`);
    i++;
  };
  const primary = (): Node => {
    const token = tokens[i++]!;
    if (token.kind === 'num') return { t: 'lit', v: Number(token.v) };
    if (token.kind === 'str') return { t: 'lit', v: token.v };
    if (token.kind === 'path')
      return Object.hasOwn(WORDS, token.v)
        ? { t: 'lit', v: WORDS[token.v] }
        : { t: 'path', p: token.v.split('.') };
    if (token.kind === 'op' && (token.v === '!' || token.v === '-'))
      return { t: 'unary', op: token.v, e: primary() };
    if (token.kind === 'op' && token.v === '(') {
      const inner = binary(0);
      expect(')');
      return inner;
    }
    if (token.kind === 'op' && token.v === '[') {
      const items: Node[] = [];
      while (!isOp(']')) {
        if (items.length) expect(',');
        items.push(binary(0));
      }
      i++;
      return { t: 'list', items };
    }
    throw new ExprError(`unexpected ${token.v} in: ${source}`);
  };
  const binary = (min: number): Node => {
    let left = primary();
    for (;;) {
      const token = tokens[i]!;
      const binding = token.kind === 'op' ? BINDING[token.v] : undefined;
      if (binding === undefined || binding < min) return left;
      i++;
      left = { t: 'bin', op: token.v, l: left, r: binary(binding + 1) };
    }
  };
  const node = binary(0);
  if (tokens[i]!.kind !== 'end') throw new ExprError(`unexpected ${tokens[i]!.v} in: ${source}`);
  return node;
}

/** The first names of every path in an expression, such as `vars.prUrl`. */
export function exprPaths(source: string): string[][] {
  const paths: string[][] = [];
  const walk = (n: Node): void => {
    if (n.t === 'path') paths.push(n.p);
    else if (n.t === 'list') n.items.forEach(walk);
    else if (n.t === 'unary') walk(n.e);
    else if (n.t === 'bin') [n.l, n.r].forEach(walk);
  };
  walk(parseExpr(source));
  return paths;
}

const truthy = (v: unknown) => (Array.isArray(v) ? v.length > 0 : Boolean(v));

function evaluate(node: Node, scope: Scope): unknown {
  switch (node.t) {
    case 'lit':
      return node.v;
    case 'path': {
      let value: unknown = scope;
      for (const name of node.p) {
        // Own keys only: a result is an agent's, and `constructor` must not reach Object's.
        if (!value || typeof value !== 'object' || !Object.hasOwn(value, name)) return null;
        value = (value as Scope)[name];
      }
      return value ?? null;
    }
    case 'list':
      return node.items.map((item) => evaluate(item, scope));
    case 'unary': {
      const value = evaluate(node.e, scope);
      return node.op === '!' ? !truthy(value) : -number(value, '-');
    }
    case 'bin': {
      const left = evaluate(node.l, scope);
      if (node.op === '&&') return truthy(left) && truthy(evaluate(node.r, scope));
      if (node.op === '||') return truthy(left) || truthy(evaluate(node.r, scope));
      if (node.op === '??') return left ?? evaluate(node.r, scope);
      const right = evaluate(node.r, scope);
      if (node.op === '==') return left === right;
      if (node.op === '!=') return left !== right;
      if (node.op === '+' && (typeof left === 'string' || typeof right === 'string'))
        return `${text(left)}${text(right)}`;
      const [a, b] = [number(left, node.op), number(right, node.op)];
      if (node.op === '<') return a < b;
      if (node.op === '>') return a > b;
      if (node.op === '<=') return a <= b;
      if (node.op === '>=') return a >= b;
      if (node.op === '+') return a + b;
      if (node.op === '-') return a - b;
      if (node.op === '*') return a * b;
      if (b === 0) throw new ExprError('division by zero');
      return a / b;
    }
  }
}

function number(value: unknown, op: string): number {
  if (typeof value === 'number') return value;
  throw new ExprError(`"${op}" needs a number, not ${JSON.stringify(value) ?? 'nothing'}`);
}

const text = (v: unknown): string =>
  v === null || v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v);

export const evaluateExpr = (source: string, scope: Scope): unknown =>
  evaluate(parseExpr(source), scope);
export const holds = (source: string, scope: Scope): boolean => truthy(evaluateExpr(source, scope));

/** A template as its text and `{{ … }}` expressions, in order; an unclosed `{{` is text. */
function pieces(template: string): { text: string; expr?: string }[] {
  const out: { text: string; expr?: string }[] = [];
  let at = 0;
  for (;;) {
    const open = template.indexOf('{{', at);
    const close = open < 0 ? -1 : template.indexOf('}}', open + 2);
    if (close < 0) break;
    if (open > at) out.push({ text: template.slice(at, open) });
    out.push({ text: '', expr: template.slice(open + 2, close) });
    at = close + 2;
  }
  if (at < template.length) out.push({ text: template.slice(at) });
  return out;
}

/** The expressions in a template. */
export const templateExprs = (template: string): string[] =>
  pieces(template).flatMap((p) => (p.expr === undefined ? [] : [p.expr]));

/** `{{ … }}` alone gives the value itself; inside other text, its text (lists as JSON). */
export function fill(template: unknown, scope: Scope): unknown {
  if (typeof template !== 'string') return template;
  const alone = pieces(template.trim());
  if (alone.length === 1 && alone[0]!.expr !== undefined)
    return evaluateExpr(alone[0]!.expr, scope);
  return pieces(template)
    .map((p) => (p.expr === undefined ? p.text : text(evaluateExpr(p.expr, scope))))
    .join('');
}
