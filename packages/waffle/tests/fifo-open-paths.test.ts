import { expect, test } from "bun:test"
import { EAGAIN, EBADF, EINTR, SUCCESS } from "../core/control/errno.js"
import { LOOKUP_SYMLINK_FOLLOW, O_CLOEXEC, O_WRITE } from "../core/wasi/constants.js"
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE, RIGHT_POLL_FD_READWRITE } from "../core/rights.js"
import { RelayLaneOp, openLane, renameLane, type OpenResult } from "./fixtures/relay-lane-ops.js"
import {
  abandonFifoCreate,
  blockedWindow,
  eventually,
  readRemoteEventually,
  TEST_CAP_MS,
  withRelayLanes,
  writeText,
  type ReadResult,
} from "./fixtures/relay-lanes.js"

// A FIFO's name only finds its inode: once an open has the inode, the directory it was named under,
// the name itself and any later FIFO at that name no longer matter to it, as on Linux. A pipe lives
// only while the FIFO has ends, so bytes nobody read go with it. Lane B, in a Worker, makes every
// first open, since making a pipe asks the page, which is the test's thread.
const READ = RIGHT_FD_READ | RIGHT_POLL_FD_READWRITE
const WRITE = RIGHT_FD_WRITE | RIGHT_POLL_FD_READWRITE
const NONBLOCK = { fdflags: FDFLAG_NONBLOCK }
/** The `/` preopen both lanes start with. */
const ROOT_FD = 3

test(
  "a FIFO writer gets close-on-exec without changing the reader",
  async () => {
    await withRelayLanes(
      async ({ a, b, mkfifo }) => {
        expect(mkfifo("p")).toBe(SUCCESS)
        const reader = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
          text: "p",
          rights: READ,
          ...NONBLOCK,
        })
        expect(reader.errno).toBe(SUCCESS)
        const nameAt = 128
        const out = 256
        new Uint8Array(a.memory.buffer).set(new TextEncoder().encode("p"), nameAt)
        expect(
          a.profileCall(
            "path_open_mode",
            ROOT_FD,
            LOOKUP_SYMLINK_FOLLOW,
            nameAt,
            1,
            O_CLOEXEC | O_WRITE,
            WRITE,
            0n,
            FDFLAG_NONBLOCK,
            0,
            out,
          ),
        ).toBe(SUCCESS)
        const fd = new DataView(a.memory.buffer).getUint32(out, true)
        expect(a.fs.client.readSlot(fd)?.cloexec).toBe(true)
        expect(a.wasi.descriptors.closeOnExec(fd)).toBe(true)
        expect(a.fs.client.readSlot(reader.fd)?.cloexec).toBe(false)
        expect(a.call("fd_close", fd)).toBe(SUCCESS)
        expect(await b.run(RelayLaneOp.CLOSE, reader.fd)).toEqual({ errno: SUCCESS })
      },
      { fifos: true },
    )
  },
  TEST_CAP_MS,
)

test(
  "closing the directory a parked open named the FIFO under still delivers the opened end",
  async () => {
    await withRelayLanes(
      async ({ a, b, mkfifo, createdFifos }) => {
        expect(mkfifo("p")).toBe(SUCCESS)
        const { fd: dir, kernelFd } = await b.run<{ fd: number; kernelFd?: number }>(
          RelayLaneOp.DUP,
          ROOT_FD,
        )
        expect(dir).toBeGreaterThan(ROOT_FD)
        expect(kernelFd).toBeNumber()
        let settled = false
        const parked = b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
          text: "p",
          rights: READ,
          dirfd: dir,
        })
        void parked.then(() => (settled = true))
        await eventually(() => createdFifos.length, 1)
        await blockedWindow()
        expect(settled).toBe(false)
        // Another thread of the process closes the directory while the open waits for a writer.
        expect(a.call("fd_close", dir)).toBe(SUCCESS)
        expect(openLane(a, "p", { rights: WRITE, dirfd: dir }).errno).toBe(EBADF)
        const writer = openLane(a, "p", { rights: WRITE })
        expect(writer.errno).toBe(SUCCESS)
        const reader = await parked
        expect(reader.errno).toBe(SUCCESS)
        expect(writeText(a, writer.fd, "kept")).toBe(SUCCESS)
        expect(a.call("fd_close", writer.fd)).toBe(SUCCESS)
        expect(await b.run<ReadResult>(RelayLaneOp.READ, reader.fd, { count: 16 })).toEqual({
          errno: SUCCESS,
          text: "kept",
        })
        expect(await b.run(RelayLaneOp.CLOSE, reader.fd)).toEqual({ errno: SUCCESS })
      },
      { fifos: true },
    )
  },
  TEST_CAP_MS,
)

test(
  "a FIFO renamed while open keeps its pipe, and a new FIFO at the old name gets a pipe of its own",
  async () => {
    await withRelayLanes(
      async ({ a, b, mkfifo, createdFifos }) => {
        expect(mkfifo("p")).toBe(SUCCESS)
        const reader = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
          text: "p",
          rights: READ,
          ...NONBLOCK,
        })
        const writer = openLane(a, "p", { rights: WRITE, ...NONBLOCK })
        expect([reader.errno, writer.errno]).toEqual([SUCCESS, SUCCESS])
        expect(renameLane(a, "p", "q")).toBe(SUCCESS)
        expect(mkfifo("p")).toBe(SUCCESS)
        expect(writeText(a, writer.fd, "old")).toBe(SUCCESS)
        expect(await readRemoteEventually(b, reader.fd)).toEqual({ errno: SUCCESS, text: "old" })
        // The new FIFO at `p` is another inode, so its first open makes another pipe.
        const fresh = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
          text: "p",
          rights: READ,
          ...NONBLOCK,
        })
        expect(fresh.errno).toBe(SUCCESS)
        expect(createdFifos).toHaveLength(2)
        const freshWriter = openLane(a, "p", { rights: WRITE, ...NONBLOCK })
        expect(freshWriter.errno).toBe(SUCCESS)
        expect(writeText(a, freshWriter.fd, "new")).toBe(SUCCESS)
        expect(await readRemoteEventually(b, fresh.fd)).toEqual({ errno: SUCCESS, text: "new" })
        // The renamed FIFO is found by its new name and still maps its first pipe.
        const renamed = openLane(a, "q", { rights: WRITE, ...NONBLOCK })
        expect(renamed.errno).toBe(SUCCESS)
        expect(createdFifos).toHaveLength(2)
        expect(writeText(a, renamed.fd, "q")).toBe(SUCCESS)
        expect(await readRemoteEventually(b, reader.fd)).toEqual({ errno: SUCCESS, text: "q" })
        expect(await b.run<ReadResult>(RelayLaneOp.READ, fresh.fd, { count: 16 })).toEqual({
          errno: EAGAIN,
          text: "",
        })
      },
      { fifos: true },
    )
  },
  TEST_CAP_MS,
)

test(
  "with every end closed between two writers, a new reader gets a fresh pipe and only the second writer's bytes",
  async () => {
    await withRelayLanes(
      async ({ a, b, mkfifo, createdFifos, unmapped }) => {
        expect(mkfifo("p")).toBe(SUCCESS)
        const reader = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
          text: "p",
          rights: READ,
          ...NONBLOCK,
        })
        const first = openLane(a, "p", { rights: WRITE, ...NONBLOCK })
        expect([reader.errno, first.errno]).toEqual([SUCCESS, SUCCESS])
        expect(writeText(a, first.fd, "a")).toBe(SUCCESS)
        expect(a.call("fd_close", first.fd)).toBe(SUCCESS)
        // The reader closes without reading: POSIX discards the bytes with the FIFO's last end, so
        // an open right after the close returns makes a fresh pipe.
        expect(await b.run(RelayLaneOp.CLOSE, reader.fd)).toEqual({ errno: SUCCESS })
        const next = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
          text: "p",
          rights: READ,
          ...NONBLOCK,
        })
        expect(next.errno).toBe(SUCCESS)
        expect(createdFifos).toHaveLength(2)
        const second = openLane(a, "p", { rights: WRITE, ...NONBLOCK })
        expect(second.errno).toBe(SUCCESS)
        expect(writeText(a, second.fd, "b")).toBe(SUCCESS)
        expect(a.call("fd_close", second.fd)).toBe(SUCCESS)
        expect(await readRemoteEventually(b, next.fd)).toEqual({ errno: SUCCESS, text: "b" })
        expect(await readRemoteEventually(b, next.fd)).toEqual({ errno: SUCCESS, text: "" })
        expect(await b.run(RelayLaneOp.CLOSE, next.fd)).toEqual({ errno: SUCCESS })
        await eventually(() => unmapped.length, 2)
        expect(new Set(unmapped).size).toBe(2)
      },
      { fifos: true },
    )
  },
  TEST_CAP_MS,
)

test(
  "a reader signalled while its CREATE is held leaves nothing mapped, and the next open makes one fresh pipe",
  async () => {
    await withRelayLanes(
      async (lanes) => {
        const { a, b, mkfifo, createdFifos, unmapped, faults } = lanes
        expect(mkfifo("p")).toBe(SUCCESS)
        const { opened, returnedWhileHeld } = await abandonFifoCreate(lanes, "p")
        expect(opened.errno).toBe(EINTR)
        expect(returnedWhileHeld).toBe(true)
        // The page answered after the opener was gone: the kernel lets that pipe go at once.
        expect(createdFifos).toHaveLength(1)
        await eventually(() => unmapped.length, 1)
        const both = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
          text: "p",
          rights: READ | WRITE,
        })
        expect(both.errno).toBe(SUCCESS)
        expect(createdFifos).toHaveLength(2)
        const reader = openLane(a, "p", { rights: READ, ...NONBLOCK })
        expect(reader.errno).toBe(SUCCESS)
        expect(createdFifos).toHaveLength(2)
        expect(await b.run(RelayLaneOp.CLOSE, both.fd)).toEqual({ errno: SUCCESS })
        expect(a.call("fd_close", reader.fd)).toBe(SUCCESS)
        await eventually(() => unmapped.length, 2)
        expect(new Set(unmapped).size).toBe(2)
        expect(faults).toEqual([])
      },
      { fifos: true },
    )
  },
  TEST_CAP_MS,
)
