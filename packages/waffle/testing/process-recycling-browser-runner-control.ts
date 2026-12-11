import {
  UnprovenGroupError,
  type BrowserProcessTree,
  type GroupExit,
  type GroupExitRound,
  type Signalled,
} from "./browser-processes.js"

type ResourceCloseEvent =
  | { kind: "started"; resource: { close(): Promise<void> } }
  | { kind: "fulfilled"; resource: { close(): Promise<void> } }
  | { kind: "rejected"; resource: { close(): Promise<void> }; reason: unknown }
export type ResourceCloseObserver = { record(event: ResourceCloseEvent): void; errors: unknown[] }
export type BrowserResourceOwner = {
  creation: Promise<{ close(): Promise<void> }>
  confirmFailedLaunch?: (error: unknown, deadline: number) => Promise<void>
  stopped: boolean
  observeClose?: ResourceCloseObserver
  /** The browser's processes, when its launch recorded them. Teardown kills them if a close hangs. */
  processes?: BrowserProcessTree
  stopping?: Promise<void>
}

/** How long a SIGKILLed browser's processes get to disappear before teardown fails. */
const KILL_CONFIRM_MS = 5000
/**
 * How long the processes left in a browser's group after its leader exited get to exit on their
 * own before teardown fails. They cannot be proven to be the browser's, so they are never
 * signalled; a helper still writing a core dump or tearing down its memory can outlive the
 * leader by several seconds.
 */
const ORPHAN_EXIT_MS = 15_000
/**
 * How long, from the start of the wait, processes already in exit get to finish when the grace
 * ends. A WebKit helper writing a core dump has outlived the grace in CI. A caller's `deadline`,
 * such as the lifecycle's cleanup fence, caps it; a process still in exit then fails teardown.
 */
const ORPHAN_EXITING_MS = 40_000
/** How often the orphaned processes are read while teardown waits for them. */
const ORPHAN_POLL_MS = 100

async function bounded<T>(operation: Promise<T>, timeoutMs: number, phase: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Process browser ${phase} did not settle during teardown`)),
          timeoutMs,
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** Resolves true when `operation` fulfills within `timeoutMs`, false when it is still pending. */
async function settlesWithin(operation: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      operation.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * How long reading the browser's processes, or listing them, may take. Reading
 * `/proc/<pid>/stat` can block behind a stuck `exec`.
 */
const PROC_READ_MS = 3000

/** The browser's process listing, or a note saying why there is none. It never blocks the kill. */
async function processListing(
  processes: BrowserProcessTree,
  pids: number[],
  signal?: AbortSignal,
): Promise<string> {
  const cancelled = "process listing skipped: teardown was cancelled"
  if (signal?.aborted) return cancelled
  let timer: ReturnType<typeof setTimeout> | undefined
  let aborted = () => {}
  const late = new Promise<string>((resolve) => {
    timer = setTimeout(
      () => resolve(`process listing did not finish within ${PROC_READ_MS} ms`),
      PROC_READ_MS,
    )
    aborted = () => resolve(cancelled)
    signal?.addEventListener("abort", aborted, { once: true })
  })
  const listing = Promise.resolve()
    .then(() => processes.describe(pids))
    .catch((error: unknown) => `process listing failed: ${String(error)}`)
  try {
    return await Promise.race([listing, late])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", aborted)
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
  const deadline = performance.now() + PROC_READ_MS
  const pending = Promise.resolve().then(() => operation(deadline))
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), PROC_READ_MS)
  })
  try {
    const result = await Promise.race([pending.then((value) => ({ value })), late])
    if (result) return result.value
    void pending.then(discard, () => {})
    throw new Error(`Process browser ${what} did not finish within ${PROC_READ_MS} ms`, {
      cause: unsettled,
    })
  } catch (error) {
    if (error instanceof Error && error.cause === unsettled) throw error
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`Process browser ${what} failed: ${reason}`, { cause: unsettled })
  } finally {
    clearTimeout(timer)
  }
}

/**
 * SIGKILLs the browser's processes; a failure or a stuck read keeps the hang as its cause. When
 * the leader is gone it signals nothing and returns why.
 */
function killBrowser(
  processes: BrowserProcessTree,
  unsettled: Error,
): Promise<Signalled | UnprovenGroupError> {
  return readBounded(
    (deadline) =>
      processes.kill(deadline).catch((error: unknown) => {
        if (error instanceof UnprovenGroupError) return error
        throw error
      }),
    "SIGKILL",
    unsettled,
    (late) => {
      if (!(late instanceof UnprovenGroupError)) late.release()
    },
  )
}

/** Another SIGKILL round for a helper forked during the first one, while the group is proven. */
async function killStragglers(
  processes: BrowserProcessTree,
  unsettled: Error,
): Promise<Signalled | undefined> {
  try {
    const round = await killBrowser(processes, unsettled)
    return round instanceof UnprovenGroupError ? undefined : round
  } catch {
    // Once the leader is reaped a straggler can no longer be proven ours; the deadline decides.
    return undefined
  }
}

/** Waits for every signalled process, and anything else left in the group, to disappear. */
async function confirmKilled(
  processes: BrowserProcessTree,
  first: Signalled,
  unsettled: Error,
): Promise<readonly number[]> {
  const rounds = [first]
  const deadline = performance.now() + KILL_CONFIRM_MS
  const remaining = () =>
    readBounded(
      async () => (await Promise.all(rounds.map((round) => round.remaining()))).flat(),
      "exit confirmation",
      unsettled,
    )
  try {
    for (let left = await remaining(); left.length; left = await remaining()) {
      if (performance.now() >= deadline)
        throw new Error(`Process browser processes outlived SIGKILL: ${left.join(", ")}`, {
          cause: unsettled,
        })
      await Bun.sleep(25)
      const round = await killStragglers(processes, unsettled)
      const signalled = new Set(rounds.flatMap((held) => held.pids))
      if (round?.pids.some((pid) => !signalled.has(pid))) rounds.push(round)
      else round?.release()
    }
    return Array.from(new Set(rounds.flatMap((round) => round.pids)))
  } finally {
    for (const round of rounds) round.release()
  }
}

/**
 * A close that passed its bound is escalated as a service manager stops a unit: after the
 * graceful request times out, SIGKILL the browser's processes. The recovery is reported, not
 * hidden. A browser whose processes were never recorded, processes that can no longer be proven
 * the browser's, a read of them that does not finish, a failed signal and a process that
 * outlives SIGKILL still fail teardown.
 */
/** How teardown waits for the processes left in a browser's group after its leader exited. */
export type OrphanWait = {
  /** How long they get to exit on their own; `ORPHAN_EXIT_MS` by default. */
  readonly graceMs?: number
  /**
   * How long, from the start of the wait, they get when every one left at the end of the grace
   * is already in exit; `ORPHAN_EXITING_MS` by default.
   */
  readonly exitingMs?: number
  /**
   * A `performance.now()` time no part of the wait passes, such as a cleanup fence. The wait reads
   * it each time it checks a deadline, so a fence set after the stop began still holds it.
   */
  readonly deadline?: number
  /** Ends the wait early, as the caller's own deadline or an interruption does. */
  readonly signal?: AbortSignal
}

/** `wait`, reading its deadline from `deadline()` each time the wait checks it. */
export function fencedOrphanWait(
  deadline: () => number,
  wait: Omit<OrphanWait, "deadline"> = {},
): OrphanWait {
  return {
    ...wait,
    get deadline() {
      return deadline()
    },
  }
}

/**
 * Settles `operation` before `deadline` (a `performance.now()` time) unless `signal` aborts first.
 * Returns undefined, without starting to wait, when either has already happened.
 */
async function beforeDeadline<T>(
  operation: () => Promise<T>,
  deadline: number,
  signal: AbortSignal | undefined,
): Promise<{ value: T } | undefined> {
  const remaining = deadline - performance.now()
  if (remaining <= 0 || signal?.aborted) return undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let aborted = () => {}
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), remaining)
    aborted = () => resolve(undefined)
    signal?.addEventListener("abort", aborted, { once: true })
  })
  try {
    const pending = Promise.resolve().then(operation)
    void pending.catch(() => {})
    return await Promise.race([pending.then((value) => ({ value })), late])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", aborted)
  }
}

/**
 * One poll of `watch` at a time: a round abandoned at a deadline is still the next one returned,
 * so the watch's rounds stay sequential across phases.
 */
function sequential(watch: GroupExit): () => Promise<GroupExitRound> {
  let inFlight: Promise<GroupExitRound> | undefined
  return () => {
    inFlight ??= watch.poll().finally(() => {
      inFlight = undefined
    })
    return inFlight
  }
}

/**
 * Inventories the group until a round settles or `deadline` (or `signal`) passes, which bounds
 * every inventory and pause. Returns whether it settled and the processes the last round found.
 */
async function watchUntil(
  next: () => Promise<GroupExitRound>,
  deadline: () => number,
  { signal, unsettled }: { signal: AbortSignal | undefined; unsettled: Error },
  left: readonly number[],
): Promise<{ settled: boolean; running: readonly number[] }> {
  let running = left
  for (;;) {
    const round = await beforeDeadline(next, deadline(), signal).catch((error: unknown) => {
      throw new Error(`Process browser orphan inventory failed: ${String(error)}`, {
        cause: unsettled,
      })
    })
    if (!round) return { settled: false, running }
    if (round.value.settled && performance.now() < deadline() && !signal?.aborted)
      return { settled: true, running }
    running = round.value.running
    if (!(await beforeDeadline(() => Bun.sleep(ORPHAN_POLL_MS), deadline(), signal)))
      return { settled: false, running }
  }
}

/** True when every process `left` is already in exit, read before `deadline`. */
async function allInExit(
  processes: BrowserProcessTree,
  left: readonly number[],
  deadline: number,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const read = Math.min(deadline, performance.now() + PROC_READ_MS)
  const found = await beforeDeadline(() => processes.exiting(left), read, signal).catch(
    () => undefined,
  )
  return found !== undefined && left.every((pid) => found.value.includes(pid))
}

/**
 * Waits for the processes left in an exited leader's group to exit on their own. Each round
 * inventories the whole group again, and only a settled round confirms it empty. The grace is
 * an absolute deadline; when it ends with every process left already in exit, the wait goes on
 * to `exitingMs` from its start. `deadline` caps both, and `signal` ends either. Past them,
 * teardown fails with what was waited for: the processes and, unless `signal` cut teardown short,
 * their state and wait channel from a listing bounded by `PROC_READ_MS`.
 */
async function awaitOrphans(
  processes: BrowserProcessTree,
  unproven: UnprovenGroupError,
  unsettled: Error,
  wait: OrphanWait,
): Promise<void> {
  const { graceMs = ORPHAN_EXIT_MS, exitingMs = ORPHAN_EXITING_MS, signal } = wait
  const started = performance.now()
  const fence = () => wait.deadline ?? Infinity
  const graceEnd = () => Math.min(started + graceMs, fence())
  const exitEnd = () => Math.min(started + exitingMs, fence())
  const next = sequential(processes.exitWatch())
  const bounds = { signal, unsettled }
  const failed = { processes, unproven, unsettled, signal }
  const grace = await watchUntil(next, graceEnd, bounds, unproven.live)
  if (grace.settled) return recovered(unproven)
  const extend =
    !signal?.aborted &&
    exitEnd() > performance.now() &&
    (await allInExit(processes, grace.running, exitEnd(), signal))
  if (!extend)
    return orphansFailed(failed, grace.running, {
      phase: `${graceMs} ms grace`,
      timedOut: `Process browser orphans did not exit within ${graceMs} ms`,
    })
  console.error(
    `Process browser orphans ${grace.running.join(", ") || "none"} are already exiting after the ${graceMs} ms grace; waiting until ${Math.round(exitEnd() - started)} ms`,
  )
  const exit = await watchUntil(next, exitEnd, bounds, grace.running)
  if (exit.settled) return recovered(unproven)
  const exitMs = Math.round(exitEnd() - started)
  return orphansFailed(failed, exit.running, {
    phase: `${exitMs} ms exit wait`,
    timedOut: `Process browser orphans did not finish exiting within ${exitMs} ms`,
  })
}

function recovered(unproven: UnprovenGroupError): void {
  console.error(
    `Process browser resource closure recovered: the leader had exited and its group emptied without a signal (${unproven.live.join(", ")} were left)`,
  )
}

/**
 * Fails teardown with the processes still running. Their listing adds state and wait channel
 * within its own bound, and a cancelled teardown does not wait for it.
 */
async function orphansFailed(
  {
    processes,
    unproven,
    unsettled,
    signal,
  }: {
    processes: BrowserProcessTree
    unproven: UnprovenGroupError
    unsettled: Error
    signal: AbortSignal | undefined
  },
  running: readonly number[],
  { phase, timedOut }: { phase: string; timedOut: string },
): Promise<never> {
  const ended = signal?.aborted
    ? `Process browser orphan wait was cancelled before its ${phase} ended`
    : timedOut
  const listing = await processListing(processes, Array.from(running), signal)
  throw new Error(
    `${ended}: ${unproven.message}; still running: ${running.join(", ") || "none"}\n${listing}`,
    { cause: unsettled },
  )
}

/** An `Error` keeps its `name: message` form; anything else is named by its type. */
function failureText(failure: unknown): string {
  if (failure instanceof Error) return String(failure)
  return typeof failure === "string" ? failure : typeof failure
}

async function killUnsettledBrowser(
  processes: BrowserProcessTree | undefined,
  unsettled: Error,
  orphans: OrphanWait,
): Promise<void> {
  if (processes?.recordError !== undefined)
    console.error(
      `${unsettled.message}; recording its processes failed: ${failureText(processes.recordError)}`,
    )
  if (!processes?.recorded) throw unsettled
  const members = await readBounded(() => processes.members(), "process inventory", unsettled)
  if (!members.length) {
    console.error(`${unsettled.message}; its processes had already exited, so none was signalled`)
    return
  }
  console.error(`${unsettled.message}; its processes:\n${await processListing(processes, members)}`)
  const first = await killBrowser(processes, unsettled)
  if (first instanceof UnprovenGroupError) return awaitOrphans(processes, first, unsettled, orphans)
  const killed = await confirmKilled(processes, first, unsettled)
  const stopped = killed.length ? killed.join(", ") : "nothing; they exited during the listing"
  console.error(`Process browser resource closure recovered: SIGKILL stopped ${stopped}`)
}

function notifyClose(observer: ResourceCloseObserver, event: ResourceCloseEvent): void {
  try {
    observer.record(event)
  } catch (reason) {
    observer.errors.push(reason)
  }
}
function closeResource(
  resource: Awaited<BrowserResourceOwner["creation"]>,
  observer?: ResourceCloseObserver,
): Promise<void> {
  if (!observer) return resource.close()
  notifyClose(observer, { kind: "started", resource })
  try {
    const promise = resource.close()
    void promise.then(
      () => notifyClose(observer, { kind: "fulfilled", resource }),
      (reason: unknown) => notifyClose(observer, { kind: "rejected", resource, reason }),
    )
    return promise
  } catch (reason) {
    notifyClose(observer, { kind: "rejected", resource, reason })
    throw reason
  }
}

/** Keep ownership until closure is confirmed, including for late launch results. */
export function stopBrowserResource<T extends BrowserResourceOwner>(
  owners: Set<T>,
  owner: T,
  timeoutMs = 10_000,
  orphans: OrphanWait = {},
): Promise<void> {
  return (owner.stopping ??= (async () => {
    const deadline = performance.now() + timeoutMs
    // Keep a late creation attached to its teardown even after the bounded caller
    // has returned. A timed-out launch must not later create an unowned browser.
    const creation = owner.creation.catch(() => undefined)
    const confirm = owner.confirmFailedLaunch
    const retirement = confirm
      ? owner.creation.catch((error: unknown) => confirm(error, deadline))
      : creation
    const closure = retirement.then(async (resource) => {
      if (resource) await closeResource(resource, owner.observeClose)
      owner.stopped = true
      owners.delete(owner)
    })
    // Observe closure immediately: creation can settle before its own deadline.
    void closure.catch(() => {})
    await bounded(creation, timeoutMs, "resource creation")
    const remaining = confirm ? Math.max(0, deadline - performance.now()) : timeoutMs
    if (await settlesWithin(closure, remaining)) return
    await killUnsettledBrowser(
      owner.processes,
      new Error("Process browser resource closure did not settle during teardown"),
      orphans,
    )
    owner.stopped = true
    owners.delete(owner)
  })())
}

/** Never let one stalled context prevent the enclosing browser from shutting down.
 * A confirmed browser close also disposes its in-flight and already-created contexts. */
export async function closeBrowserResources<
  C extends BrowserResourceOwner,
  B extends BrowserResourceOwner,
>(
  contexts: Set<C>,
  browsers: Set<B>,
  timeoutMs = 10_000,
  orphans: OrphanWait = {},
): Promise<unknown[]> {
  const errors: unknown[] = []
  for (const owner of contexts) {
    try {
      await stopBrowserResource(contexts, owner, timeoutMs, orphans)
    } catch (error) {
      errors.push(error)
    }
  }
  for (const owner of browsers) {
    try {
      await stopBrowserResource(browsers, owner, timeoutMs, orphans)
    } catch (error) {
      errors.push(error)
    }
  }
  if (browsers.size === 0) contexts.clear()
  return errors
}
