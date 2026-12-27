export interface WaitResult {
  gone: boolean;
  /** Why the last probe could not tell, when the wait ran out on probe failures. */
  error?: Error;
}

/**
 * Polls until `isUp` reports false. A probe that throws could not tell (a dropped network is not
 * a stopped daemon), so it is retried; a probe that does not answer in the time left counts the
 * same. `gone` is false once `timeoutMs` has passed.
 */
export async function waitUntilGone(
  isUp: () => Promise<boolean>,
  timeoutMs: number,
  intervalMs = 200,
): Promise<WaitResult> {
  const deadline = Date.now() + timeoutMs;
  let error: Error | undefined;
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) return { gone: false, error };
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<'expired'>((resolve) => {
      timer = setTimeout(() => resolve('expired'), left);
    });
    try {
      const up = await Promise.race([isUp(), expired]);
      if (up === false && Date.now() <= deadline) return { gone: true };
      if (up === 'expired') error = new Error('no answer from the daemon');
      else error = undefined;
    } catch (err) {
      error = err as Error;
    } finally {
      clearTimeout(timer);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
