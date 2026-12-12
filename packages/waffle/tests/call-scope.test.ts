import { expect, test } from "bun:test"
import { RIGHT_FD_READ } from "../core/rights.js"
import { SlotKind } from "../core/slot-kind.js"
import { ProcessFdTable } from "../vfs/kernel/ofd.js"
import { CallScope } from "../vfs/transport/call-scope.js"
import { LaneDescriptors } from "../vfs/transport/lane-descriptors.js"
import { LANE_CONTROL_BYTES, VfsOpcode } from "../vfs/transport/lane-layout.js"

function lane() {
  const ctrl = new Int32Array(new SharedArrayBuffer(LANE_CONTROL_BYTES))
  const descriptors = new LaneDescriptors(ctrl)
  let wakes = 0
  const guest = new CallScope(ctrl, () => {
    wakes++
    descriptors.collect()
  })
  return { guest, descriptors, wakes: () => wakes }
}

function pipeEnd(table: ProcessFdTable): number {
  return table.installEndpoint({
    kind: SlotKind.PIPE,
    endpointId: 0,
    secondary: false,
    cloexec: false,
    grant: { base: RIGHT_FD_READ, inheriting: 0n },
  })
}

const read = (fd: number) => ({ fd, right: RIGHT_FD_READ, anyOf: false })

test("an uncontended call borrows once, sends no release and leaves nothing for a later close", async () => {
  const fds = new ProcessFdTable(undefined, { lockOwnerPid: 1 })
  const fd = pipeEnd(fds)
  const { ofd } = fds.require(fd)
  const { guest, descriptors, wakes } = lane()
  guest.withGrantRights([read(fd)], () => {
    descriptors.authorize(fds, guest.requirementsFor(VfsOpcode.READ))
    expect(ofd.refCount).toBe(1)
  })
  fds.close(fd)
  expect(ofd.isClosed).toBe(true)
  expect(descriptors.lookup(fd)).toBeUndefined()
  expect(wakes()).toBe(0)
  await fds.reclaimed()
})

test("a pair keeps both original descriptions, including across a throw", async () => {
  const fds = new ProcessFdTable(undefined, { lockOwnerPid: 1 })
  const first = pipeEnd(fds)
  const second = pipeEnd(fds)
  const a = fds.require(first)
  const b = fds.require(second)
  const { guest, descriptors, wakes } = lane()
  const failure = new Error("abort call")
  const call = () => {
    descriptors.authorize(fds, guest.requirementsFor(VfsOpcode.READ))
    fds.close(first)
    fds.dup2(second, first)
    fds.close(second)
    descriptors.authorize(fds, guest.requirementsFor(VfsOpcode.READ))
    expect(fds.require(first, undefined, descriptors)).toBe(a)
    expect(fds.require(second, undefined, descriptors)).toBe(b)
    expect(fds.require(first).ofd).toBe(b.ofd)
    throw failure
  }
  expect(() => guest.withGrantRights([read(first), read(second)], call)).toThrow(failure)
  expect(wakes()).toBe(1)
  expect(a.ofd.isClosed).toBe(true)
  expect(b.ofd.refCount).toBe(1)
  await fds.closeAll()
})

test("revocation releases a displaced borrow even when its guest never returns", async () => {
  const fds = new ProcessFdTable(undefined, { lockOwnerPid: 1 })
  const fd = pipeEnd(fds)
  const { ofd } = fds.require(fd)
  const { descriptors } = lane()
  descriptors.authorize(fds, [read(fd), read(fd)])
  fds.close(fd)
  expect(ofd.refCount).toBe(1)
  descriptors.release()
  descriptors.release()
  expect(ofd.isClosed).toBe(true)
  await fds.reclaimed()
})

test("a nested umask starts without the outer grant and restores it on return", () => {
  const { guest } = lane()
  const outer = [read(4)]
  guest.withGrantRights(outer, () => {
    expect(guest.requirementsFor(VfsOpcode.READ)).toEqual(outer)
    guest.withGrantRights([], () => {
      expect(guest.requirementsFor(VfsOpcode.UMASK)).toEqual([])
    })
    expect(guest.requirementsFor(VfsOpcode.READ)).toEqual(outer)
  })
  expect(guest.requirementsFor(VfsOpcode.READ)).toEqual([])
})
