/**
 * Resolves once the page's main thread has run a task queued after this call. Every IndexedDB
 * reply this Worker has already observed has then finished its delivery on that thread.
 *
 * WebKit delivers a Worker's IndexedDB replies on the main thread. Before 324808@main (WebKit
 * bug 316265) it posts the Worker's callback there and only then drops its own reference to the
 * Worker's transaction. A Worker stopped in between leaves that reference as the last one, and
 * the main thread aborts the page destroying the Worker's object. The main thread runs one task
 * at a time, so its answer to a request queued after the reply was observed proves that delivery
 * returned. WebKit answers a Worker's `navigator.locks.query()` through the main thread; in other
 * engines it is one cheap round trip. A scope without Web Locks has no such delivery to wait for.
 */
export async function mainThreadGrace(): Promise<void> {
  const locks = (globalThis as { navigator?: { locks?: Partial<LockManager> } }).navigator?.locks;
  if (typeof locks?.query !== "function") return;
  await locks.query().catch(() => {});
}
