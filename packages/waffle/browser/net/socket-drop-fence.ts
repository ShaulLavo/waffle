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
 * The kernel numbers each socket drop and stores the number into `published` before the closing
 * call replies (`SocketDropSequence`), but the drop event reaches the page on the kernel Worker's
 * port while the guest's next call arrives on its lane port, and the two ports are not ordered.
 * Without this fence a `send` right after closing the peer could run before the peer is marked
 * closed and succeed where Linux reports `EPIPE`.
 */
export class SocketDropFence {
  private applied = 0
  private fenced: FencedCall[] = []

  constructor(private readonly published: Int32Array) {}

  /** The number of calls waiting for drops to apply. */
  get waitingCount(): number {
    return this.fenced.length
  }

  /**
   * Resolves once every drop published so far is applied; `undefined` when none is outstanding,
   * so a call that has nothing to wait for does not yield.
   */
  wait(): Promise<void> | undefined {
    const target = Atomics.load(this.published, 0)
    if (!after(target, this.applied)) return undefined
    return new Promise((resume) => this.fenced.push({ target, resume }))
  }

  /** The router applied drop `sequence`: resume the calls that waited for it. */
  applyThrough(sequence: number): void {
    if (!after(sequence, this.applied)) return
    this.applied = sequence
    if (this.fenced.length === 0) return
    const waiting = this.fenced
    this.fenced = waiting.filter((call) => after(call.target, sequence))
    for (const call of waiting) {
      if (!after(call.target, sequence)) call.resume()
    }
  }

  /** The router is disposing: resume every waiting call, which then fails as canceled. */
  releaseAll(): void {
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
      unsubscribeClosed()
      unsubscribeRef()
    },
  }
}
