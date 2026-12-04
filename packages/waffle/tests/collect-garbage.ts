/** The default collection cap. */
const COLLECTION_CAP_MS = 10_000;

/**
 * Per-test timeout for a test that calls `collectUntil`. Bun's default per-test timeout is 5 s,
 * shorter than the collection cap, so such a test passes this to `test()` to leave room for its
 * setup and the full collection window, and a real leak fails with the helper's named error.
 */
export const COLLECTION_TEST_TIMEOUT_MS = COLLECTION_CAP_MS + 10_000;

/**
 * Collect garbage until `settled` holds. Each round yields to the event loop first, so no stack
 * slot left by the caller's synchronous work can keep a target alive through JSC's conservative
 * scan, then runs a full collection. A full suite shares one heap, and a loaded runner makes each
 * collection slow, so the wait is bounded by a generous hang cap rather than a round count.
 */
export async function collectUntil(
  settled: () => boolean,
  what: string,
  capMs = COLLECTION_CAP_MS,
): Promise<void> {
  const deadline = performance.now() + capMs;
  while (true) {
    await Bun.sleep(5);
    Bun.gc(true);
    if (settled()) return;
    if (performance.now() > deadline) throw new Error(`${what} never happened within ${capMs} ms`);
  }
}
