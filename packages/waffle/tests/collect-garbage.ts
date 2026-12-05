/**
 * Full collections until `settled` holds, or until `limitMs` passes on the monotonic clock.
 * Resolves whether it settled; the caller asserts the outcome. At least five passes run, so a
 * caller without a predicate still drops what is collectible now.
 *
 * The limit is a hang cap, not a timing: a reference that is really held keeps `settled` false
 * past it. JSC scans the native stack conservatively, and a stale slot under the collector's
 * frames can keep a dead object alive across many passes from one depth (128 under CPU load
 * in #948), so each pass collects from a different depth.
 */
export async function collectGarbage(
  settled: () => boolean = () => true,
  limitMs = 10_000,
): Promise<boolean> {
  const deadline = performance.now() + limitMs;
  for (let pass = 0; pass < 5 || (!settled() && performance.now() < deadline); pass++) {
    collectFromDepth(pass % 16);
    await Bun.sleep(5);
  }
  return settled();
}

function collectFromDepth(depth: number): number {
  if (depth > 0) return collectFromDepth(depth - 1) + 1;
  Bun.gc(true);
  return 0;
}
