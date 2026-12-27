import { describe, expect, it } from 'vitest';
import { waitUntilGone } from '../src/stopwait.ts';

describe('waitUntilGone', () => {
  it('waits while the daemon still answers, then succeeds', async () => {
    let calls = 0;
    const r = await waitUntilGone(async () => ++calls < 4, 5000, 1);
    expect(r.gone).toBe(true);
    expect(calls).toBe(4);
  });

  it('gives up when the daemon outlives the timeout', async () => {
    expect((await waitUntilGone(async () => true, 30, 5)).gone).toBe(false);
  });

  it('does not take a failing probe (dropped network) for a stopped daemon', async () => {
    const r = await waitUntilGone(
      async () => {
        throw new Error('ssh: connection lost');
      },
      30,
      5,
    );
    expect(r.gone).toBe(false);
    expect(r.error?.message).toBe('ssh: connection lost');
  });

  it('keeps waiting through probe failures until the daemon is confirmed gone', async () => {
    let calls = 0;
    const r = await waitUntilGone(
      async () => {
        if (++calls < 3) throw new Error('ssh: connection lost');
        return false;
      },
      5000,
      1,
    );
    expect(r.gone).toBe(true);
  });

  it('bounds a probe that never answers', async () => {
    const t = Date.now();
    const r = await waitUntilGone(() => new Promise<boolean>(() => {}), 40, 5);
    expect(r.gone).toBe(false);
    expect(Date.now() - t).toBeLessThan(500);
  });

  it('does not report success for a slow probe that finishes after the deadline', async () => {
    const t = Date.now();
    const r = await waitUntilGone(
      () => new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 150)),
      30,
      5,
    );
    expect(r.gone).toBe(false);
    expect(Date.now() - t).toBeLessThan(120);
  });
});
