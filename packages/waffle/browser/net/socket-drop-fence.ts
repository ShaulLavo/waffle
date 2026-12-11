import type { KernelSocketRouterOptions } from "./socket-router-helpers.js"

/** The bytes of the one-word drop sequence a router shares with the fs kernel. */
export const SOCKET_DROP_SEQUENCE_BYTES = Int32Array.BYTES_PER_ELEMENT

interface FencedCall {
  readonly target: number
  readonly resume: () => void
}

/** Whether drop `sequence` comes after `applied`, across the 32-bit wrap. */
const after = (sequence: number, applied: number): boolean => ((sequence - applied) | 0) > 0

/**
 * Holds a router's lane calls until the router has applied every socket drop the fs kernel
 * published before the call arrived.
 *
 * The kernel numbers each socket drop, posts its event, and stores the number into `published`
 * before the closing call replies (`SocketDropSequence`). The drop event reaches the page on the
 * kernel Worker's port while the guest's next call arrives on its lane port, and the two ports are
 * not ordered. Without this fence a `send` right after closing the peer could run before the peer
 * is marked closed and succeed where Linux reports `EPIPE`.
 */
class SocketDropFence {
  /** The last drop applied; unset until the kernel says where the router's sequence starts. */
  private applied: number | undefined
  private fenced: FencedCall[] = []
  private ended = false

  constructor(private readonly published: Int32Array) {}

  /** The number of calls waiting for drops to apply. */
  get waitingCount(): number {
    return this.fenced.length
  }

  /** Whether the fence stopped holding calls because the kernel stopped or the router disposed. */
  get stopped(): boolean {
    return this.ended
  }

  /**
   * The kernel registered the router's sequence at `start`, the last drop numbered before the
   * router existed: the router installed no socket such a drop could concern, so it counts as
   * applied. Every later number is then within a few drops of `applied`, which keeps the 32-bit
   * comparison in `after` exact.
   */
  startAt(start: number): void {
    if (this.applied !== undefined && after(this.applied, start)) return
    this.applied = start
  }

  /**
   * Resolves once every drop published so far is applied, or the fence stopped; `undefined` when
   * none is outstanding, so a call that has nothing to wait for does not yield.
   */
  wait(): Promise<void> | undefined {
    if (this.applied === undefined) return undefined
    const target = Atomics.load(this.published, 0)
    if (!after(target, this.applied)) return undefined
    if (this.ended) return Promise.resolve()
    return new Promise((resume) => this.fenced.push({ target, resume }))
  }

  /** The router applied drop `sequence`: resume the calls that waited for it. */
  applyThrough(sequence: number): void {
    if (this.applied !== undefined && !after(sequence, this.applied)) return
    this.applied = sequence
    if (this.fenced.length === 0) return
    const waiting = this.fenced
    this.fenced = waiting.filter((call) => after(call.target, sequence))
    for (const call of waiting) {
      if (!after(call.target, sequence)) call.resume()
    }
  }

  /**
   * No drop will apply any more: the kernel stopped, so events it published may never arrive, or
   * the router is disposing. Every waiting call resumes and fails, as does any later call that
   * would wait.
   */
  stop(): void {
    this.ended = true
    const waiting = this.fenced
    this.fenced = []
    for (const call of waiting) call.resume()
  }
}

/** The drop sequence a router shares with the kernel, and the subscription that applies drops. */
export interface RouterDrops {
  readonly sab: SharedArrayBuffer
  readonly fence: SocketDropFence
  unsubscribe(): void
}

/**
 * Apply the kernel's socket drops to the router's endpoint table, in the order the kernel numbered
 * them, and resume the lane calls that waited for each.
 */
export function applySocketDrops(
  options: Pick<KernelSocketRouterOptions, "sockets" | "fs">,
  sab: SharedArrayBuffer,
): RouterDrops {
  const { sockets, fs } = options
  const fence = new SocketDropFence(new Int32Array(sab))
  // A drop that throws while applying still counts, so no call waits on it forever.
  const unsubscribeStopped = fs.onKernelStopped(() => fence.stop())
  const unsubscribeClosed = fs.onSocketLastFdClosed((endpointId, sequence) => {
    try {
      sockets.onLastFdClosed(endpointId)
    } finally {
      fence.applyThrough(sequence)
    }
  })
  const unsubscribeRef = fs.onSocketLastRefDrop((endpointId, sequence) => {
    try {
      sockets.onLastRef(endpointId)
    } finally {
      fence.applyThrough(sequence)
    }
  })
  return {
    sab,
    fence,
    unsubscribe() {
      unsubscribeStopped()
      unsubscribeClosed()
      unsubscribeRef()
    },
  }
}
