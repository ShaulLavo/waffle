import type { BrowserProcessTree, Signalled } from "./browser-processes.js";

type ResourceCloseEvent =
  | { kind: "started"; resource: { close(): Promise<void> } }
  | { kind: "fulfilled"; resource: { close(): Promise<void> } }
  | { kind: "rejected"; resource: { close(): Promise<void> }; reason: unknown };
export type ResourceCloseObserver = { record(event: ResourceCloseEvent): void; errors: unknown[] };
export type BrowserResourceOwner = {
  creation: Promise<{ close(): Promise<void> }>;
  confirmFailedLaunch?: (error: unknown, deadline: number) => Promise<void>;
  stopped: boolean;
  observeClose?: ResourceCloseObserver;
  /** The browser's processes, when its launch recorded them. Teardown kills them if a close hangs. */
  processes?: BrowserProcessTree;
  stopping?: Promise<void>;
};

/** How long a SIGKILLed browser's processes get to disappear before teardown fails. */
const KILL_CONFIRM_MS = 5000;

async function bounded<T>(operation: Promise<T>, timeoutMs: number, phase: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Process browser ${phase} did not settle during teardown`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Resolves true when `operation` fulfills within `timeoutMs`, false when it is still pending. */
async function settlesWithin(operation: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * How long reading the browser's processes, or listing them, may take. Reading
 * `/proc/<pid>/stat` can block behind a stuck `exec`.
 */
const PROC_READ_MS = 3000;

/** The browser's process listing, or a note saying why there is none. It never blocks the kill. */
async function processListing(processes: BrowserProcessTree, pids: number[]): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<string>((resolve) => {
    timer = setTimeout(
      () => resolve(`process listing did not finish within ${PROC_READ_MS} ms`),
      PROC_READ_MS,
    );
  });
  const listing = Promise.resolve()
    .then(() => processes.describe(pids))
    .catch((error: unknown) => `process listing failed: ${String(error)}`);
  try {
    return await Promise.race([listing, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs `operation` within `PROC_READ_MS`. A failure or a timeout fails teardown with the hang as
 * its cause; a result that arrives after the timeout goes to `discard`.
 */
async function readBounded<T>(
  operation: (deadline: number) => Promise<T>,
  what: string,
  unsettled: Error,
  discard: (late: T) => void = () => {},
): Promise<T> {
  const deadline = performance.now() + PROC_READ_MS;
  const pending = Promise.resolve().then(() => operation(deadline));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), PROC_READ_MS);
  });
  try {
    const result = await Promise.race([pending.then((value) => ({ value })), late]);
    if (result) return result.value;
    void pending.then(discard, () => {});
    throw new Error(`Process browser ${what} did not finish within ${PROC_READ_MS} ms`, {
      cause: unsettled,
    });
  } catch (error) {
    if (error instanceof Error && error.cause === unsettled) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Process browser ${what} failed: ${reason}`, { cause: unsettled });
  } finally {
    clearTimeout(timer);
  }
}

/** SIGKILLs the browser's processes; a failure or a stuck read keeps the hang as its cause. */
function killBrowser(processes: BrowserProcessTree, unsettled: Error): Promise<Signalled> {
  return readBounded(
    (deadline) => processes.kill(deadline),
    "SIGKILL",
    unsettled,
    (late) => late.release(),
  );
}

/** Another SIGKILL round for a helper forked during the first one, while the group is proven. */
async function killStragglers(
  processes: BrowserProcessTree,
  unsettled: Error,
): Promise<Signalled | undefined> {
  try {
    return await killBrowser(processes, unsettled);
  } catch {
    // Once the leader is reaped a straggler can no longer be proven ours; the deadline decides.
    return undefined;
  }
}

/** Waits for every signalled process, and anything else left in the group, to disappear. */
async function confirmKilled(
  processes: BrowserProcessTree,
  first: Signalled,
  unsettled: Error,
): Promise<readonly number[]> {
  const rounds = [first];
  const deadline = performance.now() + KILL_CONFIRM_MS;
  const remaining = () =>
    readBounded(
      async () => (await Promise.all(rounds.map((round) => round.remaining()))).flat(),
      "exit confirmation",
      unsettled,
    );
  try {
    for (let left = await remaining(); left.length; left = await remaining()) {
      if (performance.now() >= deadline)
        throw new Error(`Process browser processes outlived SIGKILL: ${left.join(", ")}`, {
          cause: unsettled,
        });
      await Bun.sleep(25);
      const round = await killStragglers(processes, unsettled);
      const signalled = new Set(rounds.flatMap((held) => held.pids));
      if (round?.pids.some((pid) => !signalled.has(pid))) rounds.push(round);
      else round?.release();
    }
    return Array.from(new Set(rounds.flatMap((round) => round.pids)));
  } finally {
    for (const round of rounds) round.release();
  }
}

/**
 * A close that passed its bound is escalated as a service manager stops a unit: after the
 * graceful request times out, SIGKILL the browser's processes. The recovery is reported, not
 * hidden. A browser whose processes were never recorded, processes that can no longer be proven
 * the browser's, a read of them that does not finish, a failed signal and a process that
 * outlives SIGKILL still fail teardown.
 */
async function killUnsettledBrowser(
  processes: BrowserProcessTree | undefined,
  unsettled: Error,
): Promise<void> {
  if (processes?.recordError !== undefined)
    console.error(
      `${unsettled.message}; recording its processes failed: ${String(processes.recordError)}`,
    );
  if (!processes?.recorded) throw unsettled;
  const members = await readBounded(() => processes.members(), "process inventory", unsettled);
  if (!members.length) {
    console.error(`${unsettled.message}; its processes had already exited, so none was signalled`);
    return;
  }
  console.error(
    `${unsettled.message}; its processes:\n${await processListing(processes, members)}`,
  );
  const first = await killBrowser(processes, unsettled);
  const killed = await confirmKilled(processes, first, unsettled);
  const stopped = killed.length ? killed.join(", ") : "nothing; they exited during the listing";
  console.error(`Process browser resource closure recovered: SIGKILL stopped ${stopped}`);
}

function notifyClose(observer: ResourceCloseObserver, event: ResourceCloseEvent): void {
  try {
    observer.record(event);
  } catch (reason) {
    observer.errors.push(reason);
  }
}
function closeResource(
  resource: Awaited<BrowserResourceOwner["creation"]>,
  observer?: ResourceCloseObserver,
): Promise<void> {
  if (!observer) return resource.close();
  notifyClose(observer, { kind: "started", resource });
  try {
    const promise = resource.close();
    void promise.then(
      () => notifyClose(observer, { kind: "fulfilled", resource }),
      (reason: unknown) => notifyClose(observer, { kind: "rejected", resource, reason }),
    );
    return promise;
  } catch (reason) {
    notifyClose(observer, { kind: "rejected", resource, reason });
    throw reason;
  }
}

/** Keep ownership until closure is confirmed, including for late launch results. */
export function stopBrowserResource<T extends BrowserResourceOwner>(
  owners: Set<T>,
  owner: T,
  timeoutMs = 10_000,
): Promise<void> {
  return (owner.stopping ??= (async () => {
    const deadline = performance.now() + timeoutMs;
    // Keep a late creation attached to its teardown even after the bounded caller
    // has returned. A timed-out launch must not later create an unowned browser.
    const creation = owner.creation.catch(() => undefined);
    const confirm = owner.confirmFailedLaunch;
    const retirement = confirm
      ? owner.creation.catch((error: unknown) => confirm(error, deadline))
      : creation;
    const closure = retirement.then(async (resource) => {
      if (resource) await closeResource(resource, owner.observeClose);
      owner.stopped = true;
      owners.delete(owner);
    });
    // Observe closure immediately: creation can settle before its own deadline.
    void closure.catch(() => {});
    await bounded(creation, timeoutMs, "resource creation");
    const remaining = confirm ? Math.max(0, deadline - performance.now()) : timeoutMs;
    if (await settlesWithin(closure, remaining)) return;
    await killUnsettledBrowser(
      owner.processes,
      new Error("Process browser resource closure did not settle during teardown"),
    );
    owner.stopped = true;
    owners.delete(owner);
  })());
}

/** Never let one stalled context prevent the enclosing browser from shutting down.
 * A confirmed browser close also disposes its in-flight and already-created contexts. */
export async function closeBrowserResources<
  C extends BrowserResourceOwner,
  B extends BrowserResourceOwner,
>(contexts: Set<C>, browsers: Set<B>, timeoutMs = 10_000): Promise<unknown[]> {
  const errors: unknown[] = [];
  for (const owner of contexts) {
    try {
      await stopBrowserResource(contexts, owner, timeoutMs);
    } catch (error) {
      errors.push(error);
    }
  }
  for (const owner of browsers) {
    try {
      await stopBrowserResource(browsers, owner, timeoutMs);
    } catch (error) {
      errors.push(error);
    }
  }
  if (browsers.size === 0) contexts.clear();
  return errors;
}
