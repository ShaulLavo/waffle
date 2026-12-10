// The one place a public lookup promise settles. Work underneath (reading /etc/hosts, DNS through
// the forwarder, wrappers that adopt its result) can finish at any time; the gate decides, once,
// what the caller sees, as `fetch` and `events.once` do for their `signal`.

/**
 * Run `work` and return the promise the caller sees. It settles exactly once: with the work's
 * outcome, or, the moment `closing` (the owner's disposal) or `signal` aborts first, with that
 * signal's reason. `work` gets a signal that aborts on either, so cancelling stops it; whatever it
 * settles with after the gate has settled is ignored. The gate's listener goes when it settles.
 */
export function settleGate<T>(
  signal: AbortSignal,
  closing: AbortSignal,
  work: (stop: AbortSignal) => Promise<T>,
): Promise<T> {
  const stop = AbortSignal.any([closing, signal]);
  if (stop.aborted) return Promise.reject(stop.reason);
  const gate = Promise.withResolvers<T>();
  const stopped = () => gate.reject(stop.reason);
  stop.addEventListener("abort", stopped, { once: true });
  new Promise<T>((resolve) => resolve(work(stop)))
    .then(gate.resolve, gate.reject)
    .finally(() => stop.removeEventListener("abort", stopped));
  return gate.promise;
}
