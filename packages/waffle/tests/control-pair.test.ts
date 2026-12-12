import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { ProcessError } from "../core/control/errors.js"
import {
  allocateSharedControl,
  allocateSharedControlPair,
  consumedControlBytes,
  CONTROL_GRANT_STATE_BYTES,
  createSharedControlAllocator,
  installSharedControlAllocator,
} from "../memory/control.js"
import { SharedMemoryLedger, bytes, declareSharedMemoryPlatform } from "../memory/reservations.js"
import { CHILD_LIMIT_MS } from "./subprocess-caps.js"

function bounded(limit: number) {
  return {
    kind: "bounded" as const,
    state: new SharedArrayBuffer(CONTROL_GRANT_STATE_BYTES),
    limit,
  }
}

test("a grant refuses both controls before publishing either, even after earlier allocations", () => {
  for (let remaining = 0; remaining < 16; remaining++) {
    const grant = bounded(16)
    const receipts: SharedArrayBuffer[] = []
    const restore = installSharedControlAllocator(
      createSharedControlAllocator(grant, (buffer) => receipts.push(buffer)),
    )
    try {
      const earlier = allocateSharedControl(16 - remaining)
      expect(() => allocateSharedControlPair(4, 12)).toThrow(ProcessError)
      expect(consumedControlBytes(grant)).toBe(16 - remaining)
      expect(receipts).toEqual([earlier])
    } finally {
      restore()
    }
  }
})

test("both controls are charged before the first receipt and published separately", () => {
  const grant = bounded(16)
  const receipts: SharedArrayBuffer[] = []
  const allocate = createSharedControlAllocator(grant, (buffer) => {
    expect(consumedControlBytes(grant)).toBe(16)
    receipts.push(buffer)
  })
  const restore = installSharedControlAllocator(allocate)
  try {
    const { first, second } = allocateSharedControlPair(4, 12)
    expect(first.byteLength).toBe(4)
    expect(second.byteLength).toBe(12)
    expect(receipts[0]).toBe(first)
    expect(receipts[1]).toBe(second)
    expect(() => allocate(1)).toThrow(ProcessError)
  } finally {
    restore()
  }
})

test.each([1, 2])(
  "a throw publishing receipt %i cannot return allocated controls to the grant",
  (failAt) => {
    const grant = bounded(16)
    let published = 0
    const restore = installSharedControlAllocator(
      createSharedControlAllocator(grant, () => {
        if (++published === failAt) throw new Error("receipt failed")
      }),
    )
    try {
      expect(() => allocateSharedControlPair(4, 12)).toThrow("receipt failed")
      expect(consumedControlBytes(grant)).toBe(16)
      expect(() => allocateSharedControl(1)).toThrow(ProcessError)
    } finally {
      restore()
    }
  },
)

test("constructor failure refunds only backing that was never created", () => {
  const control = fileURLToPath(new URL("./fixtures/control-pair-failure.ts", import.meta.url))
  execFileSync(process.execPath, [control], { timeout: CHILD_LIMIT_MS })
})

test("unbounded grants and page allocators publish two separate controls and restore the previous allocator", () => {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(16),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  })
  const page = new SharedMemoryLedger(platform).openRuntime(platform)
  const restorePage = installSharedControlAllocator((length) =>
    page.buffer("control", { kind: "fixed-buffer", length: bytes(length) }),
  )
  try {
    const receipts: SharedArrayBuffer[] = []
    const restoreGuest = installSharedControlAllocator(
      createSharedControlAllocator({ kind: "unbounded" }, (buffer) => receipts.push(buffer)),
    )
    try {
      const pair = allocateSharedControlPair(4, 12)
      expect(receipts[0]).toBe(pair.first)
      expect(receipts[1]).toBe(pair.second)
      expect(page.snapshot().reservedBytes).toBe(0)
    } finally {
      restoreGuest()
    }
    const pair = allocateSharedControlPair(4, 12)
    expect(page.ownsBuffer("control", pair.first)).toBe(true)
    expect(page.ownsBuffer("control", pair.second)).toBe(true)
    expect(page.snapshot().reservedBytes).toBe(16)
  } finally {
    restorePage()
    page.dispose()
  }
})
