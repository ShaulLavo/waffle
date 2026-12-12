// Run in an isolated realm. Fail the native construction step after admission, before the
// allocator could publish that backing. The grant state itself is already constructed.
import assert from "node:assert/strict"

const Native = SharedArrayBuffer
let failAt = 0
let calls = 0
globalThis.SharedArrayBuffer = new Proxy(Native, {
  construct(target, args) {
    if (++calls === failAt) throw new RangeError("construction refused")
    return Reflect.construct(target, args)
  },
})
try {
  const {
    allocateSharedControlPair,
    consumedControlBytes,
    CONTROL_GRANT_STATE_BYTES,
    createSharedControlAllocator,
    installSharedControlAllocator,
  } = await import("../../memory/control.ts")
  for (const position of [1, 2]) {
    const grant = {
      kind: "bounded" as const,
      state: new Native(CONTROL_GRANT_STATE_BYTES),
      limit: 16,
    }
    const published: number[] = []
    const restore = installSharedControlAllocator(
      createSharedControlAllocator(grant, (buffer) => published.push(buffer.byteLength)),
    )
    try {
      calls = 0
      failAt = position
      assert.throws(() => allocateSharedControlPair(4, 12), /construction refused/)
      assert.equal(calls, position)
      assert.equal(consumedControlBytes(grant), position === 1 ? 0 : 4)
      assert.deepEqual(published, position === 1 ? [] : [4])
    } finally {
      restore()
    }
  }
} finally {
  globalThis.SharedArrayBuffer = Native
}
