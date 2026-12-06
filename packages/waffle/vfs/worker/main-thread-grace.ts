/** How long a kernel's last reply waits for the main thread before going out unordered. */
const MAIN_THREAD_GRACE_MS = 1_000;

/**
 * Wait for the page's main thread to answer a request queued after this call. When it answers,
 * every IndexedDB reply this Worker had already observed has finished its delivery on that thread.
 * Replies the Worker has not observed yet are not covered.
 *
 * WebKit delivers a Worker's IndexedDB replies on the main thread. Before 324808@main (WebKit
 * bug 316265) it posts the Worker's callback there and only then drops its own reference to the
 * Worker's transaction. A Worker stopped in between leaves that reference as the last one, and
 * the main thread aborts the page destroying the Worker's object. The main thread runs one task
 * at a time, so its answer to a request queued after the reply was observed proves that delivery
 * returned. WebKit answers a Worker's `navigator.locks.query()` through the main thread; in other
 * engines it is one cheap round trip.
 *
 * Resolves `true` only for that answer. A scope without Web Locks, a query that throws or
 * rejects, or one still unanswered after `timeoutMs` resolves `false`: the caller goes on with no
 * ordering guarantee, so a stuck lock manager never holds up disposal.
 */
export async function mainThreadGrace(timeoutMs = MAIN_THREAD_GRACE_MS): Promise<boolean> {
  const locks = (globalThis as { navigator?: { locks?: Partial<LockManager> } }).navigator?.locks;
  if (typeof locks?.query !== "function") return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answered = locks.query().then(
      () => true,
      () => false,
    );
    const expired = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    return await Promise.race([answered, expired]);
  } catch {
    // A query that throws synchronously falls back like one that rejects.
    return false;
  } finally {
    clearTimeout(timer);
  }
}
