import { describe, expect, it } from 'vitest';
import { waitUntilGone } from '../src/stopwait.ts';

describe('waitUntilGone', () => {
  it('waits while the daemon still answers, then succeeds', async () => {
    let calls = 0;
    const gone = await waitUntilGone(async () => ++calls < 4, 5000, 1);
    expect(gone).toBe(true);
    expect(calls).toBe(4);
  });

  it('gives up when the daemon outlives the timeout', async () => {
    expect(await waitUntilGone(async () => true, 30, 5)).toBe(false);
  });
});
