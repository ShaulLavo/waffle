import { VfsRuntimeClient, reapVfsIdentity, revokeVfsIdentity } from "../vfs/runtime-bridge.js"
import { createTestVfsPair } from "./vfs-test-fs.js"
import { NOTIFICATION_STATE_BYTES, notificationParker } from "./fixtures/notification-park.js"
import {
  NotificationCell,
  NotificationFence,
  NotificationRelayType,
} from "../browser/notification-layout.js"
import type { NotificationRelayNotice } from "../browser/notification-relay.js"

/** How long a wait for an expected publication may hang before the case fails. */
const HANG_CAP_MS = 10_000

const yieldChannel = new MessageChannel()
/** One task turn, without the timer clamp a setTimeout loop would add. */
function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    yieldChannel.port2.onmessage = () => resolve()
    yieldChannel.port1.postMessage(0)
  })
}

/** A real timer turn: long enough on any runner for the park to reach the relay's waiter. */
const timerTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 1))

async function forward(
  state: Int32Array,
  word: Int32Array,
  iteration: number,
  park: () => void,
  settle: boolean,
): Promise<number> {
  const before = Atomics.load(state, NotificationCell.Sequence)
  park()
  // Odd handoffs give the relay time to block in its waiter first, so the notify below lands
  // on an idle relay; even ones race the park message.
  if (iteration % 2) for (let turn = 0; turn < 3; turn++) await nextTask()
  if (iteration % 2 && settle) await timerTurn()
  Atomics.add(word, 0, 1)
  const notified = Atomics.notify(word, 0)
  // A finite native wait changes timer scheduling and can mask the lost dispatch
  // wake. Bound the test from JavaScript instead.
  const waiting = Atomics.waitAsync(state, NotificationCell.Sequence, before)
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(Error(`Relay stalled at ${iteration}, notify=${notified}, sequence=${before}`)),
      1000,
    )
  })
  try {
    await Promise.race([waiting.value, timeout])
  } finally {
    clearTimeout(timer)
  }
  return notified
}

function armed(port: MessagePort): Promise<void> {
  return new Promise((resolve, reject) => {
    port.onmessage = ({ data }) => {
      if (data.type === "armed") resolve()
      else reject(Error(data.message))
    }
  })
}

/**
 * Exercise idle-to-notified dispatch without another source waking the relay.
 * Loaded dynamically by the browser runner's served bundle.
 */
export async function notificationRelayRaceCase(
  helperUrl: string,
  { iterations = 200_000, floor = 4000 } = {},
) {
  const worker = new Worker(helperUrl, { type: "module" })
  const channel = new MessageChannel()
  const state = new Int32Array(new SharedArrayBuffer(NOTIFICATION_STATE_BYTES))
  const words = Array.from({ length: 3 }, () => new Int32Array(new SharedArrayBuffer(4)))
  try {
    const ready = armed(channel.port2)
    worker.postMessage({ id: 1, port: channel.port1, state }, [channel.port1])
    channel.port2.postMessage({ type: "arm", words: words.map((cells) => ({ cells, index: 0 })) })
    await ready
    // Each handoff parks like a guest about to block on the values it observed.
    const parker = notificationParker(
      state,
      (request) => channel.port2.postMessage(request),
      () => words.map((cells) => Atomics.load(cells, 0)),
    )
    const park = () => void parker.park()
    // Both orderings must each be seen at least `floor` times: a notify that found the relay
    // blocked in its waiter (the idle path) and one that ran ahead of the park (the race).
    // How the raced handoffs split depends on scheduling, so a short side is topped up with
    // more handoffs. While blocked ones are short, odd top-ups pause on a timer first.
    const cap = iterations + 8 * floor
    let blocked = 0
    let unblocked = 0
    let iteration = 0
    for (; iteration < iterations || blocked < floor || unblocked < floor; iteration++) {
      if (iteration === cap)
        throw Error(
          `of ${iteration} handoffs, ${blocked} found the relay blocked and ${unblocked} did not`,
        )
      const word = words[iteration % words.length]!
      const settle = iteration >= iterations && blocked < floor
      if (await forward(state, word, iteration, park, settle)) blocked++
      else unblocked++
    }
    return { iterations, topUp: iteration - iterations, blocked, unblocked }
  } finally {
    Atomics.store(state, NotificationCell.Fence, NotificationFence.Closed)
    channel.port2.close()
    worker.terminate()
  }
}

/** A real relay connection armed on `words`, with a guest-shaped parker. */
async function relayConnection(
  helperUrl: string,
  words: readonly { cells: Int32Array; index: number }[],
) {
  const worker = new Worker(helperUrl, { type: "module" })
  const channel = new MessageChannel()
  const state = new Int32Array(new SharedArrayBuffer(NOTIFICATION_STATE_BYTES))
  const ready = armed(channel.port2)
  worker.postMessage({ id: 1, port: channel.port1, state }, [channel.port1])
  channel.port2.postMessage({ type: "arm", words })
  await ready
  return {
    state,
    parker: (values: () => number[]) =>
      notificationParker(state, (request) => channel.port2.postMessage(request), values),
    /** The guest disposes its connection. The relay handles requests in order and publishes
     * nothing once it reports the disposal, so the sequence is final when this resolves. */
    async dispose(): Promise<void> {
      const reported = Promise.withResolvers<void>()
      worker.onmessage = ({ data }: MessageEvent<NotificationRelayNotice>) => {
        if (data.type === "disposed") reported.resolve()
        else reported.reject(Error(`the relay reported ${data.type} instead of the disposal`))
      }
      const timer = setTimeout(
        () => reported.reject(Error(`the relay did not report the disposal in ${HANG_CAP_MS} ms`)),
        HANG_CAP_MS,
      )
      channel.port2.postMessage({ type: NotificationRelayType.Dispose })
      try {
        await reported.promise
      } finally {
        clearTimeout(timer)
      }
    },
    close() {
      Atomics.store(state, NotificationCell.Fence, NotificationFence.Closed)
      channel.port2.close()
      worker.terminate()
    },
  }
}

/**
 * Resolves true once `done` holds, rechecking after each change of the sequence, or false at
 * the hang cap. A wake alone proves nothing: the relay bumps the sequence before it notifies,
 * so a publication already seen can still deliver its notify to a later wait.
 */
async function sequenceSettles(state: Int32Array, done: () => boolean): Promise<boolean> {
  const deadline = performance.now() + HANG_CAP_MS
  for (;;) {
    // Load the sequence before checking: a change after the check then fails this wait.
    const sequence = Atomics.load(state, NotificationCell.Sequence)
    if (done()) return true
    const remaining = deadline - performance.now()
    if (remaining <= 0) return false
    const waiting = Atomics.waitAsync(state, NotificationCell.Sequence, sequence, remaining)
    if (waiting.async) await waiting.value
  }
}

/** Resolves true once the relay published past `sequence`. */
function published(state: Int32Array, sequence: number): Promise<boolean> {
  return sequenceSettles(state, () => Atomics.load(state, NotificationCell.Sequence) !== sequence)
}

/** Resolves true once the relay claimed `park`. A claim clears the active park before the
 * relay bumps the sequence. */
function claimed(state: Int32Array, park: number): Promise<boolean> {
  return sequenceSettles(state, () => Atomics.load(state, NotificationCell.ActivePark) !== park)
}

/**
 * A filesystem revoke or reap lands between the guest's readiness check and the relay's lazy
 * registration: the park carries values from before it, and the notify has already passed.
 * Loaded dynamically by the browser runner's served bundle.
 */
export async function notificationRevokeParkCase(helperUrl: string) {
  const outcomes: string[] = []
  for (const [name, revoke] of [
    ["revoke", revokeVfsIdentity],
    ["reap", reapVfsIdentity],
  ] as const) {
    const pair = createTestVfsPair()
    const client = new VfsRuntimeClient(pair.client)
    const cells = client.watches.cells
    const relay = await relayConnection(helperUrl, [{ cells, index: 3 }])
    try {
      // A reap follows a revoke; revoke first, so only the reap's own advance can wake here.
      if (name === "reap") revokeVfsIdentity(pair.client)
      const observed = Atomics.load(cells, 3)
      const sequence = Atomics.load(relay.state, NotificationCell.Sequence)
      revoke(pair.client)
      relay.parker(() => [observed]).park()
      if (!(await published(relay.state, sequence)))
        throw Error(`${name} between readiness and registration never woke the parked guest`)
      outcomes.push(name)
    } finally {
      relay.close()
      client.dispose()
      pair.client.port.close()
      pair.server.port.close()
    }
  }
  return { outcomes }
}

/**
 * A guest's wait returns (timeout or another wake) and it runs on: its park must not publish
 * on later traffic, and a fresh park must still be woken.
 *
 * The relay handles parks in order and drops a park when the next one arrives, so once the
 * fresh park is claimed the relay is done with the retired one: every round must then show
 * exactly one publication, the fresh park's.
 * Loaded dynamically by the browser runner's served bundle.
 */
export async function notificationRetiredParkCase(helperUrl: string, rounds = 50) {
  const word = new Int32Array(new SharedArrayBuffer(4))
  const relay = await relayConnection(helperUrl, [{ cells: word, index: 0 }])
  const parker = relay.parker(() => [Atomics.load(word, 0)])
  const advance = () => {
    Atomics.add(word, 0, 1)
    Atomics.notify(word, 0)
  }
  try {
    for (let round = 0; round < rounds; round++) {
      const sequence = Atomics.load(relay.state, NotificationCell.Sequence)
      parker.park()
      await nextTask()
      await nextTask()
      // The blocking call returned without a publication: the guest retires its park and runs
      // on while the source moves.
      parker.retire()
      advance()
      // Odd rounds let the relay see that move with no park active; even ones race the next park.
      if (round % 2) await timerTurn()
      const fresh = parker.park()
      advance()
      if (!(await claimed(relay.state, fresh)) || !(await published(relay.state, sequence)))
        throw Error(`round ${round}: a fresh park after a retired one was not woken`)
      const publications = Atomics.load(relay.state, NotificationCell.Sequence) - sequence
      if (publications !== 1)
        throw Error(`round ${round}: ${publications} publications; a retired park published`)
    }
    // A retired park's publication can hide behind a fresh park's bump that had not landed by
    // the round's check; the exact final count still shows it.
    await relay.dispose()
    const publications = Atomics.load(relay.state, NotificationCell.Sequence)
    if (publications !== rounds)
      throw Error(`${publications} publications for ${rounds} fresh parks`)
    return { rounds }
  } finally {
    relay.close()
  }
}
