import { expect, test } from "bun:test"
import { EBADF, EINVAL, EIO, ENOTSUP } from "../core/control/errno.js"
import { OpenDescription } from "../core/descriptors.js"
import { createSyntheticFile } from "../core/devices.js"
import {
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_READ,
  RIGHT_FD_SEEK,
  RIGHT_FD_TELL,
  RIGHT_POLL_FD_READWRITE,
} from "../core/rights.js"
import { DeviceEndpoint, SlotKind, deviceKindOf, deviceUnitOf } from "../core/slot-kind.js"
import {
  SyntheticFile,
  syntheticFileCode,
  syntheticFileText,
  type SyntheticFileName,
} from "../core/synthetic-files.js"
import { describeSlot, reserveSlot } from "../vfs/transport/slot-description.js"
import { VfsOpcode } from "../vfs/transport/lane-layout.js"
import { createKernelLane, type KernelLane } from "./fixtures/kernel-lane.js"
import {
  RelayIo,
  RelayLaneOp,
  type RelayIoResult,
  type RelaySlotRef,
  relayLanePreview1,
  filestatLane,
  seekLane,
  tellLane,
  type FilestatResult,
  type OffsetResult,
  type ProcessAttempt,
} from "./fixtures/relay-lane-ops.js"
import {
  blockedWindow,
  LANES_ROOT,
  eventually,
  openPath,
  readText,
  TEST_CAP_MS,
  withRelayLanes,
  type ReadResult,
} from "./fixtures/relay-lanes.js"

// A synthetic `/etc` file lane A opened is read by lane B, in another realm, at the one offset its
// description has: B builds the same text locally, and the kernel moves the offset in A's cell.

const SYNTHETIC_RIGHTS =
  RIGHT_FD_READ | RIGHT_FD_SEEK | RIGHT_FD_TELL | RIGHT_FD_FILESTAT_GET | RIGHT_POLL_FD_READWRITE
const WHENCE_SET = 0
const WHENCE_CUR = 1
const WHENCE_END = 2
const FILETYPE_REGULAR_FILE = 4
const FILES: readonly SyntheticFileName[] = [
  SyntheticFile.MACHINE_ID,
  SyntheticFile.HOSTS,
  SyntheticFile.RESOLV_CONF,
  SyntheticFile.SERVICES,
]

function etc(file: SyntheticFileName): string {
  return `/etc/${file}`
}

function beforeTransfer(reader: KernelLane, replace: () => void): void {
  const client = reader.fs.client
  const invoke = client.invokeSync.bind(client)
  client.invokeSync = (opcode, ...args) => {
    if (opcode === VfsOpcode.ENDPOINT_IO) {
      client.invokeSync = invoke
      replace()
    }
    return invoke(opcode, ...args)
  }
}

test(
  "a replacement before a relayed read cannot mix one file's bytes with another's cursor",
  async () => {
    await withRelayLanes(async ({ a, b, sharedFs, identity }) => {
      const first = openPath(a, etc(SyntheticFile.HOSTS), SYNTHETIC_RIGHTS)
      const next = openPath(a, etc(SyntheticFile.RESOLV_CONF), SYNTHETIC_RIGHTS)
      const { fd } = await b.run<{ fd: number }>(RelayLaneOp.DUP, first)
      // Map both cursors before the synchronous read so the page need not serve a new mapping.
      for (const source of [first, next]) await b.run(RelayLaneOp.TELL, source)
      const reader = createKernelLane(
        { client: sharedFs.connectSibling(identity), dispose() {} },
        relayLanePreview1(),
        { sibling: true },
      )
      try {
        ;(await reader.fs.relayedSyntheticFiles())(reader.wasi.descriptors)
        const slot = await b.run<RelaySlotRef>(RelayLaneOp.SLOT, fd)
        beforeTransfer(reader, () => a.fs.client.dup2Sync(next, fd))
        const result = readText(reader, fd, 4)
        expect(tellLane(a, first)).toEqual({ errno: 0, offset: 0n })
        expect(tellLane(a, next)).toEqual({ errno: 0, offset: 4n })
        expect(result).toEqual({ errno: 0, text: "name" })
        // A raw request explicitly naming the displaced slot still fails.
        const stale = await b.run<RelayIoResult>(RelayLaneOp.RELAY, fd, { io: RelayIo.TELL, slot })
        expect(stale.result).toBe(-EBADF)
      } finally {
        reader.dispose()
      }
    })
  },
  TEST_CAP_MS,
)

test(
  "B reads each synthetic file A opened at the offset A's reads left, and A continues after B",
  async () => {
    await withRelayLanes(async ({ a, b }) => {
      for (const file of FILES) {
        const text = syntheticFileText(file, a.fs.machineId)!
        const fd = openPath(a, etc(file), SYNTHETIC_RIGHTS)
        const slot = describeSlot(a.fs.client, fd)
        expect(slot.kind).toBe(SlotKind.DEVICE)
        expect(deviceKindOf(slot.endpointId)).toBe(DeviceEndpoint.SYNTHETIC_FILE)
        expect(deviceUnitOf(slot.endpointId)).toBe(syntheticFileCode(file))
        expect(slot.relay).toBe(true)

        expect(readText(a, fd, 5)).toEqual({ errno: 0, text: text.slice(0, 5) })
        expect(await b.run<ReadResult>(RelayLaneOp.READ, fd, { count: 7 })).toEqual({
          errno: 0,
          text: text.slice(5, 12),
        })
        expect(readText(a, fd, 4)).toEqual({ errno: 0, text: text.slice(12, 16) })
        // B reads the rest, then both see end of file.
        expect(await b.run<ReadResult>(RelayLaneOp.READ, fd, { count: text.length })).toEqual({
          errno: 0,
          text: text.slice(16),
        })
        expect(readText(a, fd, 4)).toEqual({ errno: 0, text: "" })
        expect(await b.run<ReadResult>(RelayLaneOp.READ, fd, { count: 4 })).toEqual({
          errno: 0,
          text: "",
        })
        expect(a.call("fd_close", fd)).toBe(0)
      }
    })
  },
  TEST_CAP_MS,
)

test(
  "after B dups A's synthetic file, both read through one shared offset",
  async () => {
    await withRelayLanes(async ({ a, b, wake }) => {
      // A adopts B's dup as every lane of a process does: through the kernel's relay.
      ;(await a.fs.relayedSyntheticFiles())(a.wasi.descriptors)
      ;(await a.fs.relayedEndpoints())(a.wasi.descriptors, {
        wake,
        checkActive() {},
        interrupted: () => false,
      })
      const text = syntheticFileText(SyntheticFile.SERVICES, a.fs.machineId)!
      const fd = openPath(a, etc(SyntheticFile.SERVICES), SYNTHETIC_RIGHTS)
      const { fd: copy } = await b.run<{ fd: number }>(RelayLaneOp.DUP, fd)
      expect(copy).not.toBe(fd)
      expect(await b.run<ReadResult>(RelayLaneOp.READ, copy, { count: 6 })).toEqual({
        errno: 0,
        text: text.slice(0, 6),
      })
      expect(readText(a, fd, 6)).toEqual({ errno: 0, text: text.slice(6, 12) })
      expect(readText(a, copy, 3)).toEqual({ errno: 0, text: text.slice(12, 15) })
      expect(await b.run<ReadResult>(RelayLaneOp.READ, fd, { count: 5 })).toEqual({
        errno: 0,
        text: text.slice(15, 20),
      })
    })
  },
  TEST_CAP_MS,
)

test(
  "B seeks and tells the offset A reads at, and the kernel refuses an invalid seek",
  async () => {
    await withRelayLanes(async ({ a, b }) => {
      const text = syntheticFileText(SyntheticFile.HOSTS, a.fs.machineId)!
      const length = BigInt(text.length)
      const fd = openPath(a, etc(SyntheticFile.HOSTS), SYNTHETIC_RIGHTS)
      const seek = (offset: bigint, whence: number) =>
        b.run<OffsetResult>(RelayLaneOp.SEEK, fd, { offset, whence })

      expect(await seek(5n, WHENCE_SET)).toEqual({ errno: 0, offset: 5n })
      expect(tellLane(a, fd)).toEqual({ errno: 0, offset: 5n })
      expect(readText(a, fd, 4)).toEqual({ errno: 0, text: text.slice(5, 9) })
      expect(await b.run<OffsetResult>(RelayLaneOp.TELL, fd)).toEqual({ errno: 0, offset: 9n })
      expect(await seek(-2n, WHENCE_CUR)).toEqual({ errno: 0, offset: 7n })
      expect(seekLane(a, fd, -3n, WHENCE_END)).toEqual({ errno: 0, offset: length - 3n })
      expect(await b.run<OffsetResult>(RelayLaneOp.TELL, fd)).toEqual({
        errno: 0,
        offset: length - 3n,
      })
      expect(await b.run<ReadResult>(RelayLaneOp.READ, fd, { count: 16 })).toEqual({
        errno: 0,
        text: text.slice(-3),
      })
      // Past the end is a valid offset that reads nothing.
      expect(await seek(length + 10n, WHENCE_SET)).toEqual({ errno: 0, offset: length + 10n })
      expect(readText(a, fd, 4)).toEqual({ errno: 0, text: "" })

      const before = tellLane(a, fd)
      expect(await seek(-1n, WHENCE_SET)).toEqual({ errno: EINVAL, offset: 0n })
      expect(await seek(0n, 7)).toEqual({ errno: EINVAL, offset: 0n })
      expect(tellLane(a, fd)).toEqual(before)
    })
  },
  TEST_CAP_MS,
)

test(
  "B's filestat of A's synthetic file reports the file A opened",
  async () => {
    await withRelayLanes(async ({ a, b }) => {
      for (const file of FILES) {
        const fd = openPath(a, etc(file), SYNTHETIC_RIGHTS)
        const own = filestatLane(a, fd)
        expect(own).toMatchObject({
          errno: 0,
          filetype: FILETYPE_REGULAR_FILE,
          size: BigInt(syntheticFileText(file, a.fs.machineId)!.length),
        })
        expect(await b.run<FilestatResult>(RelayLaneOp.FILESTAT, fd)).toEqual(own)
      }
    })
  },
  TEST_CAP_MS,
)

test(
  "the kernel maps a cursor once and drops it once, on the description's last close",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { a, b, cursors, cursorRequests, releasedCursors, sharedFs, identity } = lanes
      const fd = openPath(a, etc(SyntheticFile.RESOLV_CONF), SYNTHETIC_RIGHTS)
      expect(cursors.size).toBe(1)
      await b.run(RelayLaneOp.READ, fd, { count: 2 })
      const { fd: copy } = await b.run<{ fd: number }>(RelayLaneOp.DUP, fd)
      await b.run(RelayLaneOp.READ, copy, { count: 2 })
      await b.run(RelayLaneOp.TELL, copy)
      expect(cursorRequests).toHaveLength(1)

      expect(a.call("fd_close", fd)).toBe(0)
      expect(releasedCursors).toEqual([])
      expect((await b.run<{ errno: number }>(RelayLaneOp.CLOSE, copy)).errno).toBe(0)
      await eventually(() => releasedCursors.length, 1)
      // A round trip after the release orders any second one before the check.
      await sharedFs.host.getProcessContext(identity.contextKey)
      expect(releasedCursors).toEqual(cursorRequests)
      expect(cursors.size).toBe(0)
    })
  },
  TEST_CAP_MS,
)

test(
  "a relayed operation that reaches the kernel before A's cursor post waits for it",
  async () => {
    await withRelayLanes(async ({ a, b, holdNotices, cursorInstallers, identity }) => {
      const text = syntheticFileText(SyntheticFile.HOSTS, a.fs.machineId)!
      const { deliver } = holdNotices()
      const fd = openPath(a, etc(SyntheticFile.HOSTS), SYNTHETIC_RIGHTS)
      let answered = false
      const reply = b.run<ReadResult>(RelayLaneOp.READ, fd, { count: 4 }).finally(() => {
        answered = true
      })
      await blockedWindow()
      expect(answered).toBe(false)
      deliver()
      expect(await reply).toEqual({ errno: 0, text: text.slice(0, 4) })
      // The request names the context that installed the description: A's process.
      expect(cursorInstallers).toEqual([identity.contextKey])
    })
  },
  TEST_CAP_MS,
)

test(
  "B's exact spawn and exec refuse a relayed synthetic file with NOTSUP until it closes",
  async () => {
    await withRelayLanes(async ({ a, b }) => {
      for (const fd of [0, 1, 2]) expect(a.call("fd_close", fd)).toBe(0)
      const fd = openPath(a, etc(SyntheticFile.HOSTS), SYNTHETIC_RIGHTS)
      await b.run(RelayLaneOp.TELL, fd)
      const refused = { errno: ENOTSUP, posted: 0 } satisfies ProcessAttempt
      expect(await b.run<ProcessAttempt>(RelayLaneOp.SPAWN, fd)).toEqual(refused)
      expect(await b.run<ProcessAttempt>(RelayLaneOp.EXEC, fd)).toEqual(refused)
      expect(a.call("fd_close", fd)).toBe(0)
      expect((await b.run<ProcessAttempt>(RelayLaneOp.SPAWN, fd)).errno).toBe(0)
    })
  },
  TEST_CAP_MS,
)

/** Spin without yielding, so the kernel is mid-way through B's operation when A closes. */
function spin(microseconds: number): void {
  const until = performance.now() + microseconds / 1000
  while (performance.now() < until) {
    // Hold the thread.
  }
}

// Each window lands A's last close at a different point of B's first operation: before the kernel
// loads its cursor relay, while it loads, while it asks the page, or after.
for (const microseconds of [0, 150, 300, 600]) {
  test(
    `A's last close racing B's first cursor operation (${microseconds} µs in) settles it`,
    async () => {
      await withRelayLanes(async ({ a, b, cursors, sharedFs, identity }) => {
        const fd = openPath(a, etc(SyntheticFile.HOSTS), SYNTHETIC_RIGHTS)
        const reply = b.run<ReadResult>(RelayLaneOp.READ, fd, { count: 4 })
        await new Promise((resolve) => setTimeout(resolve, 0))
        spin(microseconds)
        expect(a.call("fd_close", fd)).toBe(0)
        expect([0, EBADF]).toContain((await reply).errno)
        await eventually(() => cursors.size, 0)
        await sharedFs.host.getProcessContext(identity.contextKey)
        expect(cursors.releasedEarly).toBe(0)
      })
    },
    TEST_CAP_MS,
  )
}

test(
  "a read waiting for its cursor post survives last close and releases the cursor after the read",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { a, b, cursors, cursorRequests, releasedCursors, holdNotices } = lanes
      const text = syntheticFileText(SyntheticFile.HOSTS, a.fs.machineId)!
      const { deliver } = holdNotices()
      const fd = openPath(a, etc(SyntheticFile.HOSTS), SYNTHETIC_RIGHTS)
      const reply = b.run<ReadResult>(RelayLaneOp.READ, fd, { count: 4 })
      await eventually(() => cursorRequests.length, 1)
      expect(a.call("fd_close", fd)).toBe(0)
      expect(releasedCursors).toEqual([])
      deliver()
      expect(await reply).toEqual({ errno: 0, text: text.slice(0, 4) })
      await eventually(() => releasedCursors.length, 1)
      expect(releasedCursors).toEqual(cursorRequests)
      expect(cursors.size).toBe(0)
      expect(cursors.releasedEarly).toBe(0)
    })
  },
  TEST_CAP_MS,
)

test(
  "B's first operation after A's root retired with the cell fails EIO: no image is left to post it",
  async () => {
    await withRelayLanes(async ({ a, b, cursors, releasedCursors }) => {
      const fd = openPath(a, etc(SyntheticFile.HOSTS), SYNTHETIC_RIGHTS)
      cursors.rootRetired(LANES_ROOT)
      expect((await b.run<ReadResult>(RelayLaneOp.READ, fd, { count: 4 })).errno).toBe(EIO)
      // The root's exit closes its descriptions; here A closes the last one.
      expect(a.call("fd_close", fd)).toBe(0)
      await eventually(() => releasedCursors.length, 1)
      expect(cursors.size).toBe(0)
    })
  },
  TEST_CAP_MS,
)

test(
  "B's operation on a cell whose post was lost fails EIO, and A's own reads go on",
  async () => {
    await withRelayLanes(async ({ a, b, cursors, holdNotices }) => {
      const text = syntheticFileText(SyntheticFile.HOSTS, a.fs.machineId)!
      const { lose } = holdNotices()
      const fd = openPath(a, etc(SyntheticFile.HOSTS), SYNTHETIC_RIGHTS)
      let answered = false
      const reply = b.run<ReadResult>(RelayLaneOp.READ, fd, { count: 4 }).finally(() => {
        answered = true
      })
      await blockedWindow()
      expect(answered).toBe(false)
      // A's image stopped with the post undelivered, and its join released without it.
      lose()
      expect((await reply).errno).toBe(EIO)
      expect((await b.run<ReadResult>(RelayLaneOp.READ, fd, { count: 4 })).errno).toBe(EIO)
      expect(readText(a, fd, 4)).toEqual({ errno: 0, text: text.slice(0, 4) })
      expect(a.call("fd_close", fd)).toBe(0)
      expect(cursors.size).toBe(0)
    })
  },
  TEST_CAP_MS,
)

/** A number the kernel holds for A's process without A's table knowing. */
const KERNEL_RESERVED_FD = 1000

test(
  "an install the kernel refuses withdraws the cursor A posted for it",
  async () => {
    await withRelayLanes(async ({ a, cursors, postedCursors }) => {
      const text = syntheticFileText(SyntheticFile.HOSTS, a.fs.machineId)!
      const description = new OpenDescription(createSyntheticFile(SyntheticFile.HOSTS, text))
      reserveSlot(a.fs.client, KERNEL_RESERVED_FD)
      const rights = { rightsBase: SYNTHETIC_RIGHTS, rightsInheriting: 0n }
      expect(() => a.wasi.descriptors.addAt(KERNEL_RESERVED_FD, description, rights)).toThrow()
      expect(postedCursors).toHaveLength(1)
      expect(cursors.size).toBe(0)
    })
  },
  TEST_CAP_MS,
)
