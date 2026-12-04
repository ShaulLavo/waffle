/**
 * Collect garbage until `settled` holds. Each round yields to the event loop first, so no stack
 * slot left by the caller's synchronous work can keep a target alive through JSC's conservative
 * scan, then runs a full collection. A full suite shares one heap, and a loaded runner makes each
 * collection slow, so the wait is bounded by a generous hang cap rather than a round count.
 */
export async function collectUntil(
  settled: () => boolean,
  what: string,
  capMs = 10_000,
): Promise<void> {
  const deadline = performance.now() + capMs;
  while (true) {
    await Bun.sleep(5);
    Bun.gc(true);
    if (settled()) return;
    if (performance.now() > deadline) throw new Error(`${what} never happened within ${capMs} ms`);
  }
}
