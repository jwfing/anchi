import { PULL_REQUEST } from '../rules/access.ts';

/** GETs `path` from GitHub's API as the user: the status and at most `max` bytes, parsed. */
export type GithubGet = (path: string, max: number) => Promise<{ status: number; data: unknown }>;

/** What GitHub says about a pull request; agents' words about it have no part in this. */
export interface PullRequestFacts {
  repo: string;
  head: string;
  base: string;
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
  checks: 'none' | 'pending' | 'success' | 'failure';
  /** Changed files that match the caller's list, at most 20. */
  protected: string[];
}

const PAGE = 100;
/** GitHub lists at most this many files of a pull request. */
const FILES_MAX = 3000;
const CHECKS_MAX = 1000;
const PASSED = new Set(['success', 'neutral', 'skipped']);
const SHA = /^[0-9a-f]{40}$/;

type Json = Record<string, unknown>;
const object = (v: unknown): Json => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('GITHUB_UNEXPECTED');
  return v as Json;
};
const list = (v: unknown): Json[] => {
  if (!Array.isArray(v)) throw new Error('GITHUB_UNEXPECTED');
  return v.map(object);
};
const string = (v: unknown): string => {
  if (typeof v !== 'string') throw new Error('GITHUB_UNEXPECTED');
  return v;
};

export async function pullRequestFacts(
  ref: string,
  protectedPaths: string[],
  get: GithubGet,
): Promise<PullRequestFacts> {
  const target = PULL_REQUEST.exec(ref);
  if (!target) throw new Error('BAD_PULL_REQUEST');
  const [, repo, number] = target;
  const read = async (path: string) => {
    const { status, data } = await get(`/repos/${repo}${path}`, 8 * 1024 * 1024);
    if (status !== 200) throw new Error(status === 404 ? 'GITHUB_NOT_FOUND' : 'GITHUB_FAILED');
    return data;
  };
  const pull = async () => object(await read(`/pulls/${number}`));
  const headOf = (p: Json) => {
    const sha = string(object(p.head).sha);
    if (!SHA.test(sha)) throw new Error('GITHUB_UNEXPECTED');
    return sha;
  };

  const first = await pull();
  const head = headOf(first);
  const touched = new Set<string>();
  const guarded = (path: string) =>
    protectedPaths.some((p) => (p.endsWith('/') ? path.startsWith(p) : path === p));
  let files = 0;
  for (let page = 1; ; page++) {
    const part = list(await read(`/pulls/${number}/files?per_page=${PAGE}&page=${page}`));
    for (const f of part)
      for (const name of [f.filename, f.previous_filename])
        if (typeof name === 'string' && guarded(name)) touched.add(name.slice(0, 300));
    files += part.length;
    if (part.length < PAGE) break;
    // The rest is not listed, so it cannot be said to be free of protected files.
    if (files >= FILES_MAX) throw new Error('PULL_REQUEST_TOO_LARGE');
  }

  const checks = await checksOf(head, read);
  // Read last: facts of two different commits must not be mixed.
  const last = await pull();
  if (headOf(last) !== head) throw new Error('PULL_REQUEST_CHANGED');
  return {
    repo: string(object(object(last.base).repo).full_name),
    head,
    base: string(object(last.base).ref),
    state: last.merged === true ? 'merged' : last.state === 'open' ? 'open' : 'closed',
    draft: last.draft === true,
    checks,
    protected: [...touched].sort().slice(0, 20),
  };
}

async function checksOf(
  head: string,
  read: (path: string) => Promise<unknown>,
): Promise<PullRequestFacts['checks']> {
  const results: ('pending' | 'success' | 'failure')[] = [];
  const all: Json[] = [];
  for (let page = 1; ; page++) {
    const part = object(await read(`/commits/${head}/check-runs?per_page=${PAGE}&page=${page}`));
    const runs = list(part.check_runs);
    all.push(...runs);
    if (all.length >= Number(part.total_count)) break;
    if (!runs.length || all.length >= CHECKS_MAX) throw new Error('GITHUB_UNEXPECTED');
  }
  const name = (run: Json) => JSON.stringify([(run.app as Json | null)?.id, run.name]);
  for (const run of all) {
    // Cancelled because another took its place: that one counts. A failure always does.
    const replaced = (other: Json) =>
      name(other) === name(run) && Number(other.id) > Number(run.id);
    if (run.conclusion === 'cancelled' && all.some(replaced)) continue;
    results.push(
      run.status !== 'completed'
        ? 'pending'
        : PASSED.has(String(run.conclusion))
          ? 'success'
          : 'failure',
    );
  }
  // The older commit statuses, which some CI still uses. Combined, `pending` also means none.
  const status = object(await read(`/commits/${head}/status`));
  if (Number(status.total_count) > 0)
    results.push(
      status.state === 'success' ? 'success' : status.state === 'pending' ? 'pending' : 'failure',
    );
  if (results.includes('failure')) return 'failure';
  if (results.includes('pending')) return 'pending';
  return results.length ? 'success' : 'none';
}
