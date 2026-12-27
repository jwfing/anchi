import { expect, it } from 'vitest';
import { type GithubGet, pullRequestFacts } from '../src/proxy/pull-request.ts';

const A = 'a'.repeat(40);
const pull = (more: object = {}) => ({
  head: { sha: A },
  base: { ref: 'main', repo: { full_name: 'acme/app' } },
  state: 'open',
  merged: false,
  draft: false,
  ...more,
});
const run = (conclusion: string | null) => ({
  status: conclusion ? 'completed' : 'queued',
  conclusion,
});

function github(over: {
  pulls?: object[];
  files?: object[];
  runs?: object[];
  status?: object;
}): GithubGet {
  const pulls = over.pulls ?? [pull()];
  return async (path) => {
    const page = Number(/&page=(\d+)/.exec(path)?.[1] ?? 1);
    const cut = (all: object[]) => all.slice((page - 1) * 100, page * 100);
    if (path === '/repos/acme/app/pulls/7')
      return { status: 200, data: pulls.length > 1 ? pulls.shift() : pulls[0] };
    if (path.startsWith('/repos/acme/app/pulls/7/files'))
      return { status: 200, data: cut(over.files ?? [{ filename: 'src/a.ts' }]) };
    if (path.startsWith(`/repos/acme/app/commits/${A}/check-runs`)) {
      const all = over.runs ?? [run('success')];
      return { status: 200, data: { total_count: all.length, check_runs: cut(all) } };
    }
    if (path === `/repos/acme/app/commits/${A}/status`)
      return { status: 200, data: over.status ?? { state: 'pending', total_count: 0 } };
    return { status: 404, data: {} };
  };
}
const facts = (over: Parameters<typeof github>[0] = {}, guarded: string[] = []) =>
  pullRequestFacts('acme/app#7', guarded, github(over));

it('reads the head, state and checks of a pull request', async () => {
  expect(await facts()).toEqual({
    repo: 'acme/app',
    head: A,
    base: 'main',
    state: 'open',
    draft: false,
    checks: 'success',
    protected: [],
  });
  const checks = async (over: Parameters<typeof github>[0]) => (await facts(over)).checks;
  expect(await checks({ runs: [] })).toBe('none');
  expect(await checks({ runs: [run('success'), run(null)] })).toBe('pending');
  expect(await checks({ runs: [run(null), run('cancelled')] })).toBe('failure');
  expect(await checks({ runs: [], status: { state: 'error', total_count: 1 } })).toBe('failure');
  // A cancelled run counts unless a newer one of the same check took its place.
  const named = (id: number, conclusion: string | null, name = 'ci') => ({
    ...run(conclusion),
    id,
    name,
    app: { id: 1 },
  });
  expect(await checks({ runs: [named(2, 'success'), named(1, 'cancelled')] })).toBe('success');
  expect(await checks({ runs: [named(2, null), named(1, 'cancelled')] })).toBe('pending');
  expect(await checks({ runs: [named(1, 'success'), named(2, 'cancelled')] })).toBe('failure');
  expect(await checks({ runs: [named(2, 'success', 'x'), named(1, 'cancelled')] })).toBe('failure');
  expect(await checks({ runs: [named(2, 'success'), named(1, 'failure')] })).toBe('failure');
  // One failure on the second page still counts.
  expect(await checks({ runs: [...Array(100).fill(run('success')), run('failure')] })).toBe(
    'failure',
  );
});

it('names the protected files a change touches, renamed away ones too', async () => {
  const files = [
    ...Array.from({ length: 100 }, (_, i) => ({ filename: `src/${i}.ts` })),
    { filename: 'src/ci.yml', previous_filename: '.github/workflows/ci.yml' },
    { filename: 'LICENSE.md' },
  ];
  expect((await facts({ files }, ['.github/', 'LICENSE'])).protected).toEqual([
    '.github/workflows/ci.yml',
  ]);
});

it('gives no facts rather than doubtful ones', async () => {
  await expect(facts({ pulls: [pull(), pull({ head: { sha: 'b'.repeat(40) } })] })).rejects.toThrow(
    'PULL_REQUEST_CHANGED',
  );
  await expect(
    facts({ files: Array.from({ length: 3000 }, (_, i) => ({ filename: `f${i}` })) }),
  ).rejects.toThrow('PULL_REQUEST_TOO_LARGE');
  await expect(pullRequestFacts('acme/app#8', [], github({}))).rejects.toThrow('GITHUB_NOT_FOUND');
  await expect(facts({ pulls: [pull({ head: { sha: 'main' } })] })).rejects.toThrow(
    'GITHUB_UNEXPECTED',
  );
});
