// The one shared memory of a threaded process's epoch: created with its main image, sealed by exit
// or exec, and retired after the `images` fence once every image's Worker stopped.

import { RECHECK_MS } from "../../../core/lifetime.js"
import type { BrokerPumpClock } from "../../process-broker.js"
import type { ThreadModuleDeclaration } from "../../../memory/declarations.js"
import type { RuntimeReservations } from "../../../memory/reservations.js"
import { MAIN_THREAD_ID } from "../../../proc/directory/arbiter.js"
import { readOutcome } from "../../../proc/outcome.js"
import type { ProcessContext } from "../../../proc/types.js"
import {
  workerProcessDirectoryId,
  type WorkerProcessTransport,
} from "../../../proc/worker-client.js"
import type { WorkerLaunchOptions } from "../contracts.js"
import type { RuntimeChild, SharedGuestImages } from "../image-records.js"
import type { DetachedWorkerExit } from "../worker-image.js"

/** An exited child can leave the live image table before its Worker reports physical exit.
 * Keep only the outstanding retirements, and give them one shared deadline at disposal.
 * Expiry leaves the ordinary ledger rules for unproven exits intact. */
export class SharedMemoryHost {
  readonly #pending = new Set<Promise<void>>()

  constructor(
    readonly reservations: RuntimeReservations,
    readonly report: (error: unknown) => void,
    private readonly clock: BrokerPumpClock,
  ) {}

  async track(pending: Promise<void>): Promise<void> {
    this.#pending.add(pending)
    try {
      await pending
    } catch (error) {
      this.report(error)
    } finally {
      this.#pending.delete(pending)
    }
  }

  async joinRetirements(): Promise<void> {
    if (!this.#pending.size) return
    const deadline = Promise.withResolvers<void>()
    const { set, clear } = this.clock
    const timer = set(deadline.resolve, RECHECK_MS)
    try {
      await Promise.race([Promise.allSettled(this.#pending), deadline.promise])
    } finally {
      clear(timer)
      this.#pending.clear()
    }
  }
}

/**
 * The shared memory of a threaded process's epoch, charged once at its declared maximum, and the
 * main image's alias of it.
 */
export function createSharedGuest(
  host: SharedMemoryHost,
  transport: WorkerProcessTransport,
  declaration: ThreadModuleDeclaration,
): SharedGuestImages {
  const backing = host.reservations.sharedGuests.create({
    ...declaration,
    owner: {
      directory: workerProcessDirectoryId(transport),
      pid: transport.pid,
      generation: transport.generation,
    },
  })
  try {
    const alias = backing.alias(MAIN_THREAD_ID)
    return {
      backing,
      alias,
      threads: new Map(),
      sealed: false,
      ended: false,
    }
  } catch (error) {
    void host.track(retireAbandoned(backing))
    throw error
  }
}

/** A reserved backing belongs to the successor only when that image starts. */
export function bindSharedGuest(
  context: ProcessContext,
  shared: SharedGuestImages,
  launch: WorkerLaunchOptions,
): void {
  shared.launch = launch
  context.registerRevocation(() => sealSharedGuest(context, shared))
}

/** A selected outcome closes the backing to new images; an exec replacement selects none. */
function sealSharedGuest(context: ProcessContext, shared: SharedGuestImages): void {
  const winner = readOutcome(context.outcome)
  if (!winner) return
  shared.backing.seal(winner)
  shared.sealed = true
}

/**
 * No Worker ever received the backing: it retires at once. A failure is reported, never thrown,
 * so the launch's own error is the one its caller sees.
 */
export function abandonSharedGuest(host: SharedMemoryHost, shared: SharedGuestImages): void {
  try {
    shared.alias.abortBeforeTransfer()
  } catch (error) {
    host.report(error)
  }
  shared.retiring ??= host.track(retireAbandoned(shared.backing))
}

async function retireAbandoned(backing: SharedGuestImages["backing"]): Promise<void> {
  await backing.fence({ kind: "no-agent" })
  backing.retire()
}

/** The main image's alias, transferred once its ticket launched. */
export function transferSharedGuest(shared: SharedGuestImages): WebAssembly.Memory {
  const { memory } = shared.alias.transfer()
  shared.memory = memory
  return memory
}

/**
 * The main image of a threaded process stopped. Its alias settles once its Worker's exit is
 * proven; an unproven exit keeps the backing charged as debt. The backing retires after the
 * `images` fence, which needs every image's stop started first: the thread images' stops
 * started with the main image's, and each starts its alias stop before it settles.
 */
export function retireSharedGuest(
  host: SharedMemoryHost,
  child: RuntimeChild,
  shared: SharedGuestImages,
  observer: DetachedWorkerExit["observer"],
): void {
  const aliasStop = shared.alias.stop({
    idle: () => {},
    terminate: () =>
      new Promise<void>((resolve, reject) =>
        observer.whenExited((proven) =>
          proven ? resolve() : reject(new Error("the main image's Worker exit is unproven")),
        ),
      ),
    cleanup: () => {},
  })
  aliasStop.catch(() => {})
  if (!shared.retiring) {
    shared.retiring = fenceSharedGuest(child, shared, aliasStop)
    // Exec needs the rejecting proof itself. Disposal tracks the same promise and reports failure.
    void host.track(shared.retiring)
  }
}

async function fenceSharedGuest(
  child: RuntimeChild,
  shared: SharedGuestImages,
  aliasStop: Promise<unknown>,
): Promise<void> {
  const threadStops = Array.from(shared.threads.values(), (record) => record.stopped.promise)
  await Promise.allSettled(threadStops)
  try {
    if (!shared.sealed) throw new Error("a threaded process stopped without sealing admission")
    await shared.backing.fence({
      kind: "images",
      revoked: Promise.allSettled([child.revocation, aliasStop]),
    })
  } catch (error) {
    shared.backing.fail(error)
    throw error
  } finally {
    shared.backing.retire()
  }
}
