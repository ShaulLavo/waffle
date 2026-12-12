import type { ThreadImageWorkers } from "./threads-runtime-images.js"
import {
  admissionLayout,
  fatalLayout,
  fatalReadSentinels,
  growthLayout,
  killLayout,
  overlapLayout,
  tidLayout,
} from "./threads-runtime-regression-modules.js"

/**
 * Generous: an outcome that does not arrive in this long is a hang, not a slow host. It stays
 * under the test's own cap so a hang fails here and the run still disposes its runtime.
 */
const HANG_CAP_MS = 15_000
const POLL_MS = 5
/** wasi-threads reports a refused spawn as a negated errno. */
const SPAWN_REFUSED = -6
const WAIT_OK = 0
const WAIT_TIMED_OUT = 2

export function check(value: unknown, label: string): asserts value {
  if (!value) throw new Error(label)
}

export function deadline<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), HANG_CAP_MS)
    }),
  ]).finally(() => clearTimeout(timer))
}

export async function until(predicate: () => boolean, label = "thread observation"): Promise<void> {
  let timer: ReturnType<typeof setInterval>
  await deadline(
    new Promise<void>((resolve, reject) => {
      const poll = () => {
        try {
          if (predicate()) resolve()
        } catch (error) {
          reject(error)
        }
      }
      timer = setInterval(poll, POLL_MS)
      poll()
    }),
    label,
  ).finally(() => clearInterval(timer))
}

type Images = ThreadImageWorkers

/** Wait for the thread to say it is about to block, so the stop lands on a blocked process. */
export async function awaitKillPoint(images: Images): Promise<void> {
  await until(() => images.memories.size === 1, "process memory")
  await until(() => images.word(killLayout.arrived) === 1, "thread reached its blocking call")
}

function checkFatalWrites(images: Images): void {
  const p = fatalLayout
  check(
    images.word(p.bytes) === fatalReadSentinels.payload &&
      images.word(p.count) === fatalReadSentinels.count,
    "the stdin read wrote to the guest after the exit",
  )
  for (const address of [p.sentinels, p.sentinels + 4, p.sentinels + 8, p.sentinels + 12])
    check(images.word(address) === 0, `a guest call returned after the exit, at ${address}`)
}

export async function releaseFatalThread(images: Images): Promise<void> {
  await until(() => images.started.size === 3, "three threads started")
  checkFatalWrites(images)
  images.signal(fatalLayout.exit)
}

/** After the process ended: no blocked call came back, and every image stopped. */
export function checkFatalRetirement(images: Images) {
  checkFatalWrites(images)
  const threads = Array.from(images.started)
  threads.sort((a, b) => a - b)
  return { threads }
}

export async function runOverlappingWaits(images: Images) {
  const p = overlapLayout
  await until(() => images.started.has(2), "wait32 thread started")
  images.signal(p.launchSecond)
  await until(() => images.started.has(3), "wait64 thread started")
  images.signal(p.canaryGate)
  await until(() => images.wake64(p.waits[1]) === 1, "wake the parked wait64")
  await until(() => images.retired(3), "wait64 thread returns")
  check(!images.returned.has(2), "wait32 stayed parked while the wait64 returned")
  await until(() => images.wake32(p.waits[0]) === 1, "wake the parked wait32")
  await until(() => images.retired(2), "wait32 thread returns")
  const results = p.results.map((address) => [images.word(address), images.word(address + 4)])
  check(
    results.every(([notified, timedOut]) => notified === WAIT_OK && timedOut === WAIT_TIMED_OUT),
    `notify and timeout results ${JSON.stringify(results)}`,
  )
  images.signal(p.finish)
  return { results }
}

export async function runThreadAdmission(images: Images) {
  const p = admissionLayout
  await until(() => images.retired(2), "the returning thread retired")
  const refused = images.word(p.refused)
  check(refused === SPAWN_REFUSED, `spawn past the cap answered ${refused}`)
  check(images.threadImages === 4, "the refused spawn launched a thread image")
  images.signal(p.retry)
  await until(
    () => images.word(p.replacementEntry) !== 0 && images.word(p.recorded) !== 0,
    "replacement entered and main recorded its spawn",
  )
  const replacement = images.word(p.replacement)
  check(
    replacement === 6 && images.word(p.replacementEntry) === replacement,
    `replacement thread ${replacement} entered as ${images.word(p.replacementEntry)}`,
  )
  return { refused, replacement }
}

export async function runThreadIds(images: Images) {
  const p = tidLayout
  const first = [2, 3, 4, 5]
  await until(() => first.every((tid) => images.retired(tid)), "first four threads retired")
  images.signal(p.gate)
  const second = p.entries.slice(first.length)
  await until(() => second.every((address) => images.word(address) !== 0), "two more entered")
  images.signal(p.release)
  await until(() => images.retired(6) && images.retired(7), "two more threads retired")
  images.signal(p.finish)
  const results = p.results.map((address) => images.word(address))
  const entries = p.entries.map((address) => images.word(address))
  const expected = first.concat([6, 7])
  check(
    results.every((tid, index) => tid === expected[index] && entries[index] === tid),
    `thread ids ${JSON.stringify({ results, entries })}`,
  )
  return { results }
}

export function checkReceivingGrowth(images: Images) {
  const pages = images.memory.buffer.byteLength / 65536
  check(pages === growthLayout.initialPages + 2, `process memory has ${pages} pages`)
  return { pages }
}
