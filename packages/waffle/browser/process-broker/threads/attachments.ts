import {
  parkLaneWaitCells,
  readWaitRegistration,
  WAIT32_BYTES,
  WAIT64_BYTES,
  type WaitWidth,
} from "../../../core/control/park-lane.js"
import { ProcessErrno, ProcessError } from "../../../proc/types.js"
import type { VfsConnection as FilesystemConnection } from "../../../vfs/runtime-bridge.js"
import type { ProcessOwnerChannel } from "../process-owner.js"
import type { SocketLaneHold, SocketLaneManager } from "../socket-lanes.js"
import type { ThreadParkHold } from "./park.js"

/**
 * Per-thread attachments of one process epoch: the park word, the supervised-wait registration,
 * the fs lane, the owner request area, the socket lane and optional providers (graphics in W3).
 * Every attachment follows the same four steps:
 *
 * - attach: on the page, before the thread's Worker is constructed; returns what the start
 *   request posts. A refusal releases the earlier attachments and fails the start. A provider
 *   that already witnessed no more access is withheld: it posts `null` and never sees the thread.
 * - revoke: refuse new work, wake the thread, and settle accepted work at its commit point. The
 *   stop joins the settlement before it terminates the thread.
 * - detach: after the thread's physical stop witness (or its provider's no-more-access witness).
 *   An unproven stop records debt instead: the provider keeps its resource and does not close.
 * - close: once per epoch per provider, after every thread detached with proof.
 */
export interface AttachedThread {
  /** Unique within the epoch; the initial thread is `MAIN_THREAD_ID`. */
  readonly tid: number
}

/** A provider's own proof that no thread of the epoch can reach its resource any more. */
export interface ProviderWitness {
  noMoreAccess(): void
}

/** Why an attachment detaches, which decides how its resource is released. */
export const DetachWitness = Object.freeze({
  /** The start request never reached a Worker (refused attach, construction or post failure). */
  UNPOSTED: "unposted",
  /** The thread's Worker is proven stopped. */
  STOPPED: "stopped",
  /** The Worker's stop could not be proven: the resource stays as debt and the provider stays open. */
  UNPROVEN: "unproven",
  /** The provider's no-more-access witness, with the thread possibly still running. */
  PROVIDER: "provider",
} as const)
export type DetachWitness = (typeof DetachWitness)[keyof typeof DetachWitness]

export interface ThreadAttachmentProvider<Posted = unknown> {
  readonly name: string
  /** Before Worker construction. May throw to refuse the thread (its start fails `EAGAIN`). */
  attach(thread: AttachedThread, witness: ProviderWitness): Posted
  /** Before stop: refuse new work, wake the thread, settle accepted requests at commit. */
  revoke(thread: AttachedThread): void | Promise<void>
  /** After a witness that the thread can no longer reach the resource. */
  detach(thread: AttachedThread, witness: DetachWitness): void
  /** Once per epoch, after every detach of the epoch. */
  close?(epoch: number): void
}

export const AttachmentStep = Object.freeze({
  ATTACHED: "attached",
  REVOKED: "revoked",
  DETACHED: "detached",
  /** Detached without proof: kept as debt until the provider's own no-more-access witness. */
  UNPROVEN: "unproven",
} as const)
export type AttachmentStep = (typeof AttachmentStep)[keyof typeof AttachmentStep]

interface ProviderState {
  readonly provider: ThreadAttachmentProvider
  readonly threads: Map<number, { readonly thread: AttachedThread; step: AttachmentStep }>
  witnessed: boolean
  closed: boolean
}

export type PostedAttachments = Readonly<Record<string, unknown>>

export const AttachmentName = Object.freeze({
  PARK: "park",
  WAIT: "wait",
  FS: "fs",
  SOCKET: "socket",
  OWNER: "owner",
} as const)

/** The attachments of one process epoch and the order of their steps. */
export class ThreadAttachmentEpoch {
  readonly #providers: ProviderState[]
  readonly #settlements = new Map<number, Promise<void>>()
  /** Per thread, each revoked provider's own settlement. */
  readonly #providerSettlements = new Map<number, Map<string, Promise<void>>>()
  #retired = false

  constructor(
    readonly epoch: number,
    providers: readonly ThreadAttachmentProvider[],
    private readonly report: (error: unknown) => void,
  ) {
    this.#providers = providers.map((provider) => ({
      provider,
      threads: new Map(),
      witnessed: false,
      closed: false,
    }))
  }

  /**
   * Attach every provider to `thread`, in order. A refusal detaches what was attached so far
   * (no Worker has mapped it) and rethrows the provider's error; a retired epoch refuses with
   * `EAGAIN`. A provider that witnessed no more access is withheld (`null`).
   */
  attach(thread: AttachedThread): PostedAttachments {
    if (this.#retired) throw new ProcessError(ProcessErrno.AGAIN, "process epoch has retired")
    const posted: Record<string, unknown> = {}
    const attached: ProviderState[] = []
    try {
      for (const state of this.#providers) {
        if (state.witnessed) {
          posted[state.provider.name] = null
          continue
        }
        posted[state.provider.name] = state.provider.attach(thread, this.#witness(state))
        state.threads.set(thread.tid, { thread, step: AttachmentStep.ATTACHED })
        attached.push(state)
      }
    } catch (error) {
      for (const state of attached.toReversed())
        this.#detachOne(state, thread.tid, DetachWitness.UNPOSTED)
      throw error
    }
    return posted
  }

  /**
   * Revoke every attachment of `thread` and settle them. Settlement never waits for anything
   * that needs the thread's own stop (pins drop on the stop witness, in `detach`). Every
   * provider is revoked even when one refuses; once all settled, the settlement rejects with
   * the refusals, synchronous or not, so a fence that joins it fails as the failed step would.
   * The first synchronous refusal is also rethrown at once, for a revoker whose own failure it
   * is; a later call returns the same settlement.
   */
  revoke(thread: AttachedThread): Promise<void> {
    const settled = this.#settlements.get(thread.tid)
    if (settled) return settled
    const byProvider = new Map<string, Promise<void>>()
    const refusals: unknown[] = []
    for (const state of this.#providers) {
      const entry = state.threads.get(thread.tid)
      if (entry?.step !== AttachmentStep.ATTACHED) continue
      entry.step = AttachmentStep.REVOKED
      let settled: Promise<void>
      try {
        settled = Promise.resolve(state.provider.revoke(thread))
      } catch (error) {
        refusals.push(error)
        settled = Promise.reject(error)
      }
      // The whole settlement carries the failure; a joined provider settlement rethrows it.
      settled.catch(() => {})
      byProvider.set(state.provider.name, settled)
    }
    const settlement = Promise.allSettled(byProvider.values()).then(rejectRevokeFailures)
    this.#settlements.set(thread.tid, settlement)
    this.#providerSettlements.set(thread.tid, byProvider)
    if (refusals.length) settlement.catch(() => {})
    if (refusals.length === 1) throw refusals[0]
    if (refusals.length > 1) throw new AggregateError(refusals, "thread attachment revoke failed")
    return settlement
  }

  /**
   * The settlement of `provider`'s revocation of `thread`, once `revoke` ran and the provider
   * was attached: a fence that needs one step (the filesystem's quiescence) joins it alone.
   */
  revoked(provider: string, tid: number): Promise<void> | undefined {
    return this.#providerSettlements.get(tid)?.get(provider)
  }

  /** The thread can no longer reach its attachments: each detaches; closes run when due. */
  detach(thread: AttachedThread, witness: DetachWitness): void {
    for (const state of this.#providers) this.#detachOne(state, thread.tid, witness)
    this.#settlements.delete(thread.tid)
    this.#providerSettlements.delete(thread.tid)
  }

  /** No thread attaches after this; each provider closes once its last thread detached with proof. */
  retire(): void {
    this.#retired = true
    for (const state of this.#providers) this.#closeIfDue(state)
  }

  step(provider: string, tid: number): AttachmentStep | undefined {
    return this.#providers.find((state) => state.provider.name === provider)?.threads.get(tid)?.step
  }

  #witness(state: ProviderState): ProviderWitness {
    return {
      noMoreAccess: () => {
        state.witnessed = true
        for (const tid of Array.from(state.threads.keys()))
          this.#detachOne(state, tid, DetachWitness.PROVIDER)
        this.#closeIfDue(state)
      },
    }
  }

  #detachOne(state: ProviderState, tid: number, witness: DetachWitness): void {
    const entry = state.threads.get(tid)
    if (!entry) return
    if (entry.step === AttachmentStep.UNPROVEN) {
      // The provider already recorded the debt; only its own witness proves no access now.
      if (witness !== DetachWitness.PROVIDER) return
      state.threads.delete(tid)
      this.#closeIfDue(state)
      return
    }
    const proven = witness !== DetachWitness.UNPROVEN
    entry.step = proven ? AttachmentStep.DETACHED : AttachmentStep.UNPROVEN
    if (proven) state.threads.delete(tid)
    try {
      state.provider.detach(entry.thread, witness)
    } catch (error) {
      this.report(error)
    }
    this.#closeIfDue(state)
  }

  #closeIfDue(state: ProviderState): void {
    if (state.closed || state.threads.size > 0) return
    if (!this.#retired && !state.witnessed) return
    state.closed = true
    try {
      state.provider.close?.(this.epoch)
    } catch (error) {
      this.report(error)
    }
  }
}

/**
 * A provider whose resource is each thread's own: `make` builds the thread's provider when it
 * attaches, and its revoke and detach reach only that one. A refused attach keeps nothing.
 */
export function perThreadAttachment<Posted>(
  name: string,
  make: (thread: AttachedThread) => ThreadAttachmentProvider<Posted>,
): ThreadAttachmentProvider<Posted> {
  const providers = new Map<number, ThreadAttachmentProvider<Posted>>()
  return {
    name,
    attach: (thread, witness) => {
      const provider = make(thread)
      const posted = provider.attach(thread, witness)
      providers.set(thread.tid, provider)
      return posted
    },
    revoke: (thread) => providers.get(thread.tid)?.revoke(thread),
    detach: (thread, witness) => {
      const provider = providers.get(thread.tid)
      providers.delete(thread.tid)
      provider?.detach(thread, witness)
    },
  }
}

/**
 * Wake a thread parked in a supervised wait (`interrupt/wait.ts`) without its cooperation:
 * notify the registered guest address, yielding between notifies, until the registration's
 * generation changes (the waiter left the wait) or `stopped()` reports the stop witness.
 * A notify that lands between the waiter's check and its `Atomics.wait` is followed by another.
 * Other waiters on the address see a spurious wake. The guest value is never written.
 */
export async function notifySupervisedWait(
  registration: Int32Array,
  memory: ArrayBufferLike,
  stopped: () => boolean,
): Promise<void> {
  const first = readWaitRegistration(registration)
  if (!first) return
  const notify = waiterNotifier(memory, first.address, first.width)
  for (;;) {
    const current = readWaitRegistration(registration)
    if (current?.generation !== first.generation || stopped()) return
    notify()
    await yieldTurn()
  }
}

function waiterNotifier(memory: ArrayBufferLike, address: number, width: WaitWidth): () => void {
  if (width === WAIT64_BYTES) {
    const view = new BigInt64Array(memory)
    return () => void Atomics.notify(view, address / WAIT64_BYTES, Number.POSITIVE_INFINITY)
  }
  const view = new Int32Array(memory)
  return () => void Atomics.notify(view, address / WAIT32_BYTES, Number.POSITIVE_INFINITY)
}

function yieldTurn(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, 0)
  return promise
}

function rejectRevokeFailures(results: readonly PromiseSettledResult<void>[]): void {
  const errors = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason as unknown] : [],
  )
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, "thread attachment revoke failed")
}

/** Whether a detach witness proves the thread's Worker can no longer map the resource. */
function witnessProven(witness: DetachWitness): boolean {
  return witness !== DetachWitness.UNPROVEN
}

/** The thread's park lane: its park word, start permit and wait registration. */
export function parkAttachment(
  hold: ThreadParkHold,
  bindSignalWake: (view: Int32Array) => () => void,
): ThreadAttachmentProvider<SharedArrayBuffer> {
  return {
    name: AttachmentName.PARK,
    attach: () => {
      hold.bindSignalWake(bindSignalWake(hold.view))
      hold.retainGuest()
      return hold.sab
    },
    revoke: () => hold.wake(),
    detach: (_thread, witness) => {
      if (witness === DetachWitness.UNPOSTED) hold.abortUnposted()
      else hold.settleGuest(witnessProven(witness))
    },
  }
}

/**
 * The supervised-wait registration in the park lane. Revocation starts the notify loop over the
 * thread's shared memory, when it has one, and never waits for it.
 */
export function waitAttachment(
  lane: SharedArrayBuffer,
  memory: () => ArrayBufferLike | undefined,
  report: (error: unknown) => void,
): ThreadAttachmentProvider<Int32Array> {
  const cells = parkLaneWaitCells(lane)
  let stopped = false
  return {
    name: AttachmentName.WAIT,
    attach: () => cells,
    revoke: () => {
      const shared = memory()
      if (shared) void notifySupervisedWait(cells, shared, () => stopped).catch(report)
    },
    detach: () => {
      stopped = true
    },
  }
}

export interface FilesystemAttachmentHost {
  /** Connect the lane and record it as held by a Worker. */
  connect(): FilesystemConnection
  /** Refuse new requests on the lane; settles once claimed ones reached their commit point. */
  revoke(): void | Promise<void>
  /** Every Worker that held the lane stopped (`proven: false` keeps it as debt). */
  stopped(proven: boolean): void
}

export function filesystemAttachment(
  host: FilesystemAttachmentHost,
  report: (error: unknown) => void,
): ThreadAttachmentProvider<FilesystemConnection> {
  let connection: FilesystemConnection | undefined
  return {
    name: AttachmentName.FS,
    attach: () => (connection = host.connect()),
    revoke: () => host.revoke(),
    detach: (_thread, witness) => {
      host.stopped(witnessProven(witness))
      if (witness !== DetachWitness.UNPOSTED) return
      // No Worker received the lane: close the page's end and let the kernel release it now,
      // since no later revocation reaches a detached attachment.
      connection?.port.close()
      void Promise.resolve()
        .then(() => host.revoke())
        .catch(report)
    },
  }
}

export function socketAttachment(
  lanes: SocketLaneManager,
  prepare: () => SocketLaneHold | undefined,
): ThreadAttachmentProvider<SocketLaneHold | undefined> {
  let hold: SocketLaneHold | undefined
  return {
    name: AttachmentName.SOCKET,
    attach: () => (hold = prepare()),
    revoke: () => lanes.detach(hold),
    detach: (_thread, witness) => {
      if (witness !== DetachWitness.UNPOSTED) {
        lanes.settleGuest(hold, witnessProven(witness))
        return
      }
      lanes.closeGuestPort(hold)
      void lanes.detach(hold)
    },
  }
}

export interface OwnerRegistration {
  readonly key: number
  readonly channel: ProcessOwnerChannel
}

export interface OwnerAttachmentHost {
  /** Register the image's request area and doorbell key; undefined when the root has no owner. */
  register(): OwnerRegistration | undefined
  /**
   * Close the image to new claims. Returns the owner's acknowledgement: it settles once the
   * owner dropped the image's park and permit views and finished its accepted requests, or once
   * the owner can no longer reach the image. Undefined when it already cannot.
   */
  retire(key: number): Promise<void> | undefined
  stopped(key: number, proven: boolean): void
}

export function ownerAttachment(
  host: OwnerAttachmentHost,
): ThreadAttachmentProvider<OwnerRegistration | undefined> {
  let owner: OwnerRegistration | undefined
  return {
    name: AttachmentName.OWNER,
    attach: () => (owner = host.register()),
    // Settles only after the owner closed the image to new claims and finished accepted ones.
    revoke: () => (owner ? host.retire(owner.key) : undefined),
    detach: (_thread, witness) => {
      if (!owner) return
      if (witness !== DetachWitness.UNPOSTED) {
        host.stopped(owner.key, witnessProven(witness))
        return
      }
      owner.channel.attachments.close()
      owner.channel.kick?.close()
      // The owner's acknowledgement only fulfills, and no Worker holds the area to wait for.
      void host.retire(owner.key)
      // No Worker ever received the request area: its guest side is unmapped.
      host.stopped(owner.key, true)
    },
  }
}
