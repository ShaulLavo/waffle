import type { PipeEndpointHandle } from "../../proc/pipes.js"

function reclaim(
  endpoint: ReturnType<typeof import("../../proc/pipes.js").attachPipeEndpoint>,
): string {
  try {
    endpoint.forProcess(endpoint.pid + 1).close()
    return "reclaimed"
  } catch (error) {
    if (error instanceof Error && error.message.includes("revoked")) return "revoked"
    throw error
  }
}

/** Stop after the selection bit is set and before relay delivery is published. */
function pausePromotion(atomics: typeof Atomics, buffer: SharedArrayBuffer, gate: Int32Array) {
  const selectionOffset = 32
  const or = atomics.or
  atomics.or = ((array: BigInt64Array, index: number, mask: bigint) => {
    const previous = or(array, index, mask)
    if (array.buffer === buffer && array.byteOffset === selectionOffset) {
      self.postMessage("selecting relay")
      Atomics.wait(gate, 0, 0)
    }
    return previous
  }) as typeof atomics.or
}

const isolated = import("./pipes-intrinsics.ts").then(({ isolatedPipes }) => isolatedPipes())
self.onmessage = async ({
  data,
}: MessageEvent<{
  handle: PipeEndpointHandle
  gate: Int32Array
  operation: "pause" | "read" | "hold" | "reclaim" | "promote"
  /** For "hold": the pause point to stop at, holding whatever the operation holds there. */
  point?: string
}>) => {
  const { pipes, atomics: A, hooks } = await isolated
  if (data.operation === "promote") {
    pausePromotion(A, data.handle.buffer, data.gate)
    const remote = pipes.attachPipeController(data.handle, { relay: "manual" })
    remote.retain(data.handle.pid + 1, "read")
    self.postMessage("promoted")
    return
  }
  const endpoint = pipes.attachPipeEndpoint(data.handle)
  if (data.operation === "reclaim") {
    hooks.pipePause = (point) => {
      if (point !== "reclaim.advanced") return
      self.postMessage("paused")
      Atomics.wait(data.gate, 0, 0)
    }
    self.postMessage(reclaim(endpoint))
    return
  }
  if (data.operation === "hold") {
    let paused = false
    hooks.pipePause = (point) => {
      if (paused || point !== data.point) return
      paused = true
      self.postMessage("paused")
      Atomics.wait(data.gate, 0, 0)
    }
    const bytes = new Uint8Array([66])
    self.postMessage(
      data.handle.mode === "write" ? endpoint.tryWrite([bytes]) : endpoint.tryRead([bytes]),
    )
    return
  }
  if (data.operation === "read") {
    self.postMessage("ready")
    const output = new Uint8Array(1)
    let count = 0
    while (endpoint.read([output]) === 1) {
      if (output[0] !== 123) throw new Error("corrupt reused writer payload")
      Atomics.store(data.gate, 0, ++count)
      Atomics.notify(data.gate, 0)
    }
    self.postMessage(count)
    return
  }
  const cas = A.compareExchange
  let paused = false
  A.compareExchange = ((array: BigInt64Array, index: number, old: bigint, next: bigint) => {
    if (!paused && array instanceof BigInt64Array && (old & (1n << 32n)) === 0n) {
      paused = true
      self.postMessage("paused")
      Atomics.wait(data.gate, 0, 0)
    }
    return cas(array, index, old, next)
  }) as typeof A.compareExchange
  try {
    self.postMessage(endpoint.tryWrite([new Uint8Array([66])]))
  } finally {
    A.compareExchange = cas
  }
}
