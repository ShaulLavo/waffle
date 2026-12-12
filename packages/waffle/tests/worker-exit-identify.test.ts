import { expect, jest, test } from "bun:test"
import { WorkerLifetimeType } from "../core/worker-exit-lock.js"
import { outcomeWord } from "../proc/outcome.js"
import { WorkerExitObserver, WorkerImage } from "../browser/process-broker/worker-image.js"
import { FakeLocks } from "./fixtures/fake-locks.js"

// Before it ends a Worker it just posted, `WorkerImage.terminate` waits, within a bound, for the
// Worker to report its lifetime: a Worker ended before it reports can never prove its exit.

/** Longer than any test may run: a wait that ends sooner ended on the report, not its bound. */
const UNREACHED_BOUND_MS = 60_000
/** How long a test lets a wait run before it calls the wait still pending. */
const HANG_CAP_MS = 2_000
const SHORT_BOUND_MS = 10
const PENDING = "pending"
const REPORTED = "reported"

function armed(observer = new WorkerExitObserver()) {
  const locks = new FakeLocks() as unknown as LockManager
  const arm = observer.armLifetime(locks)
  const report = (client?: string) =>
    observer.identify({
      type: WorkerLifetimeType.REPORT,
      name: arm.exit,
      ...(client ? { client } : {}),
    })
  return { observer, report }
}

const settledWithin = (wait: Promise<unknown>) =>
  Promise.race([wait.then(() => REPORTED), Bun.sleep(HANG_CAP_MS).then(() => PENDING)])

test("every concurrent wait for a posted Worker's lifetime ends when it reports", async () => {
  const { observer, report } = armed()
  try {
    const waits = [
      observer.awaitIdentified(UNREACHED_BOUND_MS),
      observer.awaitIdentified(UNREACHED_BOUND_MS),
    ]
    expect(await Promise.race([Promise.all(waits), Bun.sleep(1).then(() => PENDING)])).toBe(PENDING)
    report("guest-worker")
    expect(await settledWithin(Promise.all(waits))).toBe(REPORTED)
    // Once reported, there is nothing to wait for.
    expect(observer.awaitIdentified(UNREACHED_BOUND_MS)).toBeUndefined()
  } finally {
    observer.cancel()
  }
})

test("a wait for a lifetime that cannot be reported ends at once", async () => {
  const { observer, report } = armed()
  try {
    const wait = observer.awaitIdentified(UNREACHED_BOUND_MS)
    // A Worker that could not take its lifetime locks reports no client; its watch is dropped.
    report()
    expect(await settledWithin(wait!)).toBe(REPORTED)
  } finally {
    observer.cancel()
  }
})

test("a wait for a Worker that never reports ends at its bound", async () => {
  const { observer } = armed()
  try {
    expect(await settledWithin(observer.awaitIdentified(SHORT_BOUND_MS)!)).toBe(REPORTED)
  } finally {
    observer.cancel()
  }
})

test("an image with no lifetime to report never waits", () => {
  expect(new WorkerExitObserver().awaitIdentified(UNREACHED_BOUND_MS)).toBeUndefined()
})

// Arm the real image observer in Bun, where a Worker would normally use a close event.
// Nothing is launched, so detaching the observer has no ticket to settle.
function coldSibling() {
  const image = new WorkerImage(
    { pid: 3, parentPid: 1, job: 1, generation: 1, executable: "/cold", at: {} },
    new BigInt64Array(1),
    new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)),
    outcomeWord(),
    { recoverReservations() {} },
  )
  const { observer } = image.detachExitObserver()
  if (!(observer instanceof WorkerExitObserver)) throw new Error("Missing image observer")
  return { image, ...armed(observer) }
}

const AFTER_UNWIND_MS = 1_350

test("a cold sibling can report after guest unwind and settle both bootstrap callers", async () => {
  const { image, observer, report } = coldSibling()
  jest.useFakeTimers()
  try {
    const first = image.settleBootstrap()
    jest.advanceTimersByTime(AFTER_UNWIND_MS)
    expect(jest.getTimerCount()).toBe(1)
    const second = image.settleBootstrap()
    expect(jest.getTimerCount()).toBe(1)
    report("guest-worker")
    await Promise.all([first, second])
    expect(observer.awaitIdentified(SHORT_BOUND_MS)).toBeUndefined()
  } finally {
    observer.cancel()
    jest.useRealTimers()
  }
})

test("an expired bootstrap cannot restart its wait or prove an unidentified exit", async () => {
  const { image, observer } = coldSibling()
  jest.useFakeTimers()
  try {
    const wait = image.settleBootstrap()
    jest.advanceTimersByTime(UNREACHED_BOUND_MS)
    await wait
    const second = image.settleBootstrap()
    expect(jest.getTimerCount()).toBe(0)
    await second
    const exit = Promise.withResolvers<boolean>()
    observer.whenExited(exit.resolve)
    observer.expectExit(true, false)
    expect(await exit.promise).toBe(false)
  } finally {
    observer.cancel()
    jest.useRealTimers()
  }
})
