/**
 * Full collections until `settled` holds, or until `limitMs` passes on the monotonic clock.
 * Resolves whether it settled; the caller asserts the outcome. At least five passes run, so a
 * caller without a predicate still drops what is collectible now.
 *
 * The limit is a hang cap, not a timing: a reference that is really held keeps `settled` false
 * past it. JSC scans the native stack conservatively, and a stale slot under the collector's
 * frames can keep a dead object alive across many passes from one depth (128 under CPU load
 * in #948). Each pass therefore runs in a fresh event-loop turn, scrubs dead stack frames with
 * non-pointer integers, collects from a varying depth, yields for finalizers, and only checks
 * `settled` after collection so a `WeakRef.deref()` never runs right before `Bun.gc(true)` in
 * the same turn.
 */
export async function collectGarbage(
  settled: () => boolean = () => true,
  limitMs = 10_000,
): Promise<boolean> {
  const deadline = performance.now() + limitMs;
  // Unwind the caller's synchronous frame before the first collection.
  await Bun.sleep(5);
  for (let pass = 0; ; pass++) {
    scrubStack(64, pass);
    collectFromDepth(pass % 16);
    await Bun.sleep(5);
    if (pass < 4) continue;
    if (settled()) return true;
    if (performance.now() >= deadline) return false;
    // End the turn after `settled()` (which may call `WeakRef.deref()`) before the next GC.
    await Bun.sleep(0);
  }
}

function scrubStack(depth: number, seed: number): number {
  const a = seed ^ 0x1111;
  const b = seed ^ 0x2222;
  const c = seed ^ 0x3333;
  const d = seed ^ 0x4444;
  if (depth > 0) return (scrubStack(depth - 1, seed + 1) + a + b + c + d) | 0;
  return (a + b + c + d) | 0;
}

function collectFromDepth(depth: number): number {
  if (depth > 0) return collectFromDepth(depth - 1) + 1;
  Bun.gc(true);
  return 0;
}
