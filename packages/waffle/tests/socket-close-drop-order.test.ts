import { expect, test } from "bun:test"
import {
  NET_DOMAIN_UNIX,
  NET_MSG_DONTWAIT,
  NET_MSG_NOSIGNAL,
  NET_PROTO_DEFAULT,
  NET_TYPE_STREAM,
} from "../browser/net/socket-lane-layout.js"
import type { SocketDropListener, SocketKernelBridge } from "../browser/net/socket-router.js"
import { ECANCELED, EPIPE, SUCCESS } from "../core/control/errno.js"
import { createNetHarness, type NetTestHarness } from "./fixtures/n1-socket-harness.js"

/** Bounds a hang only; every wait below ends on an outcome long before it. */
const HANG_CAP_MS = 10_000

/**
 * A bridge whose socket drop events the test holds back, as a busy page or a slow kernel port
 * delays them, while the guest's next call arrives on its own lane port. It can also lose the
 * held events and report the kernel stopped, as when the kernel Worker dies after posting them.
 */
class HeldDrops {
  private held = true
  private lost = false
  private readonly queue: (() => void)[] = []
  private readonly kernelStopped = new Set<() => void>()

  wrap(base: SocketKernelBridge): SocketKernelBridge {
    return {
      ...base,
      onSocketLastFdClosed: (listener) => base.onSocketLastFdClosed(this.deliver(listener)),
      onSocketLastRefDrop: (listener) => base.onSocketLastRefDrop(this.deliver(listener)),
      onKernelStopped: (listener) => {
        this.kernelStopped.add(listener)
        const unsubscribe = base.onKernelStopped(listener)
        return () => {
          this.kernelStopped.delete(listener)
          return unsubscribe()
        }
      },
    }
  }

  release(): void {
    this.held = false
    for (const deliver of this.queue.splice(0)) deliver()
  }

  /** The held events never arrive. */
  lose(): void {
    this.lost = true
    this.queue.length = 0
  }

  /** Run the stop listeners, as the page does once the kernel Worker's exit is proven. */
  stopKernel(): void {
    for (const listener of Array.from(this.kernelStopped)) listener()
  }

  private deliver(listener: SocketDropListener): SocketDropListener {
    return (endpointId, sequence) => {
      if (this.lost) return
      if (!this.held) {
        listener(endpointId, sequence)
        return
      }
      this.queue.push(() => listener(endpointId, sequence))
    }
  }
}

/** Resolves once `call` settled or the router holds it behind a published drop. */
async function settledOrFenced<T>(h: NetTestHarness, call: Promise<T>): Promise<void> {
  let settled = false
  const markSettled = () => {
    settled = true
  }
  // Only marks settlement: the caller awaits `call` itself, so its outcome surfaces there.
  void call.then(markSettled, markSettled)
  const deadline = Date.now() + HANG_CAP_MS
  while (!settled && h.router.fencedCallCount === 0) {
    if (Date.now() > deadline) throw new Error("the call neither settled nor waited on a drop")
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

/** A socketpair end whose peer the guest has closed. */
async function closedPeer(h: NetTestHarness) {
  const worker = await h.spawnWorker()
  const pair = await worker.call<{ errno: number; fds: [number, number] }>({
    op: "socketpair",
    domain: NET_DOMAIN_UNIX,
    type: NET_TYPE_STREAM,
    protocol: NET_PROTO_DEFAULT,
  })
  expect(pair.errno).toBe(SUCCESS)
  const [kept, closed] = pair.fds
  const closing = await worker.call<{ errno: number }>({ op: "close", fd: closed })
  expect(closing.errno).toBe(SUCCESS)
  return { worker, kept }
}

test("a send after closing the peer of a socketpair fails EPIPE while the drop event is still in flight", async () => {
  const drops = new HeldDrops()
  const h = await createNetHarness({ wrapBridge: (base) => drops.wrap(base) })
  try {
    const { worker, kept } = await closedPeer(h)
    const sending = worker.call<{ errno: number; sigpipeCount: number }>({
      op: "send",
      fd: kept,
      data: new Uint8Array([0x78]),
      flags: NET_MSG_NOSIGNAL,
    })
    await settledOrFenced(h, sending)
    drops.release()
    const sent = await sending
    expect(sent.errno).toBe(EPIPE)
    expect(sent.sigpipeCount).toBe(0)
  } finally {
    drops.release()
    await h.dispose()
  }
})

test("a nonblocking recv after closing the peer of a socketpair reads end of file while the drop event is still in flight", async () => {
  const drops = new HeldDrops()
  const h = await createNetHarness({ wrapBridge: (base) => drops.wrap(base) })
  try {
    const { worker, kept } = await closedPeer(h)
    const receiving = worker.call<{ errno: number; read: number }>({
      op: "recv",
      fd: kept,
      len: 1,
      flags: NET_MSG_DONTWAIT,
    })
    await settledOrFenced(h, receiving)
    drops.release()
    const received = await receiving
    expect(received.errno).toBe(SUCCESS)
    expect(received.read).toBe(0)
  } finally {
    drops.release()
    await h.dispose()
  }
})

test("a call held for a drop that never arrives fails ECANCELED once the kernel stops", async () => {
  const drops = new HeldDrops()
  const h = await createNetHarness({ wrapBridge: (base) => drops.wrap(base) })
  try {
    const { worker, kept } = await closedPeer(h)
    drops.lose()
    const sending = worker.call<{ errno: number }>({
      op: "send",
      fd: kept,
      data: new Uint8Array([0x78]),
      flags: NET_MSG_NOSIGNAL,
    })
    await settledOrFenced(h, sending)
    expect(h.router.fencedCallCount).toBe(1)
    drops.stopKernel()
    expect((await sending).errno).toBe(ECANCELED)
    // A later call that would wait for the lost drop fails at once too.
    const again = await worker.call<{ errno: number }>({
      op: "send",
      fd: kept,
      data: new Uint8Array([0x78]),
      flags: NET_MSG_NOSIGNAL,
    })
    expect(again.errno).toBe(ECANCELED)
  } finally {
    await h.dispose()
  }
})
