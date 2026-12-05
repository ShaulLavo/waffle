/**
 * A same-origin guest that knows nothing private: it reads lock names from `query()` and steals
 * or holds them, as guest JavaScript could. Replies with the names it touched.
 */
interface Order {
  readonly id: number;
  readonly prefix: string;
  /**
   * `steal` takes and releases at once; `hold` takes and keeps until `release`; `queue` waits
   * behind the holder without stealing, until `release`.
   */
  readonly action: "steal" | "hold" | "queue" | "release";
  readonly kind: "exit" | "anchor";
  /** Touch at most this many of the matching locks. */
  readonly limit?: number;
}

const kept = new Map<string, () => void>();

async function attack(order: Order): Promise<string[]> {
  if (order.action === "release") {
    for (const release of kept.values()) release();
    kept.clear();
    return [];
  }
  const { held = [] } = await navigator.locks.query();
  const names = held
    .map((lock) => lock.name ?? "")
    .filter((name) => name.startsWith(order.prefix) && name.includes(`-${order.kind}-`))
    .slice(0, order.limit);
  if (order.action === "queue") {
    for (const name of names) queue(name);
    return names;
  }
  await Promise.all(names.map((name) => take(name, order.action === "hold")));
  return names;
}

/** A plain request queued behind the holder; it never steals, and leaves on `release`. */
function queue(name: string): void {
  const leave = new AbortController();
  kept.set(name, () => leave.abort());
  void navigator.locks.request(name, { signal: leave.signal }, () => {}).catch(() => {});
}

function take(name: string, keep: boolean): Promise<void> {
  const taken = Promise.withResolvers<void>();
  void navigator.locks.request(name, { steal: true }, () => {
    taken.resolve();
    if (!keep) return undefined;
    return new Promise<void>((release) => kept.set(name, release));
  });
  return taken.promise;
}

self.onmessage = (event: MessageEvent<Order>) => {
  const { id } = event.data;
  void attack(event.data).then((names) => self.postMessage({ id, names }));
};
