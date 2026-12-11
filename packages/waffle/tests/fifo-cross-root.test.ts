import { expect, test } from "bun:test"
import { EINTR, SUCCESS } from "../core/control/errno.js"
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE, RIGHT_POLL_FD_READWRITE } from "../core/rights.js"
import { KERNEL_FIFO_HOLDER_PID } from "../proc/identity.js"
import {
  RelayLaneOp,
  openLane,
  type OpenResult,
  type PollResult,
} from "./fixtures/relay-lane-ops.js"
import {
  abandonFifoCreate,
  B_ROOT,
  B_ROOT_DIRECTORY,
  blockedWindow,
  eventually,
  LANES_ROOT,
  readEventually,
  TEST_CAP_MS,
  withRelayLanes,
  writeText,
  type ReadResult,
} from "./fixtures/relay-lanes.js"

// A FIFO opened across roots: lane B, a process in a root of its own, makes the FIFO's pipe, which
// is charged to its root, and lane A, in another root, opens the same FIFO. The pipe outlives the
// root that made it, as Linux keeps a pipe inode while any holder lives: A keeps reading and
// writing after B's root retired, and A's last close refunds B's directory and collects the
// holder row B's root enrolled. Lane C, another lane of A's process in a Worker, opens where A's
// blocking calls would hold the page's thread.
const READ = RIGHT_FD_READ | RIGHT_POLL_FD_READWRITE
const WRITE = RIGHT_FD_WRITE | RIGHT_POLL_FD_READWRITE
const NONBLOCK = { fdflags: FDFLAG_NONBLOCK }
/** `poll_oneoff`'s event type for a descriptor that became readable. */
const EVENTTYPE_FD_READ = 1

test(
  "a foreign root keeps a FIFO after its creator root retires, and its last close refunds it",
  async () => {
    await withRelayLanes(
      async ({
        a,
        b,
        mkfifo,
        createdFifos,
        unmapped,
        directories,
        registries,
        retireB,
        laneOfA,
      }) => {
        expect(mkfifo("p")).toBe(SUCCESS)
        const theirReader = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
          text: "p",
          rights: READ,
          ...NONBLOCK,
        })
        const theirWriter = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
          text: "p",
          rights: WRITE,
        })
        expect([theirReader.errno, theirWriter.errno]).toEqual([SUCCESS, SUCCESS])
        expect(createdFifos).toHaveLength(1)
        const holderRow = () => registries.get(B_ROOT)!.enrolledPids()
        expect(holderRow()).toContain(KERNEL_FIFO_HOLDER_PID)
        // Lane A opens both ends of the FIFO B's root made.
        const reader = openLane(a, "p", { rights: READ, ...NONBLOCK })
        const writer = openLane(a, "p", { rights: WRITE, ...NONBLOCK })
        expect([reader.errno, writer.errno]).toEqual([SUCCESS, SUCCESS])
        expect(await b.run(RelayLaneOp.CLOSE, theirReader.fd)).toEqual({ errno: SUCCESS })
        expect(await b.run(RelayLaneOp.CLOSE, theirWriter.fd)).toEqual({ errno: SUCCESS })
        retireB()
        let refunded = false
        const refund = directories.unmapped(B_ROOT_DIRECTORY).then((proven) => {
          refunded = true
          return proven
        })
        // A's ends still move bytes through the pipe B's retired root made.
        expect(writeText(a, writer.fd, "kept")).toBe(SUCCESS)
        expect(await readEventually(a, reader.fd)).toEqual({ errno: SUCCESS, text: "kept" })
        expect(refunded).toBe(false)
        expect(holderRow()).toContain(KERNEL_FIFO_HOLDER_PID)
        expect(a.call("fd_close", writer.fd)).toBe(SUCCESS)
        expect(await readEventually(a, reader.fd)).toEqual({ errno: SUCCESS, text: "" })
        expect(a.call("fd_close", reader.fd)).toBe(SUCCESS)
        // The last close anywhere releases the pipe once, collects the row and refunds B's root.
        expect(await refund).toBe(true)
        expect(unmapped).toHaveLength(1)
        expect(holderRow()).not.toContain(KERNEL_FIFO_HOLDER_PID)
        expect(createdFifos).toHaveLength(1)
        // The next open, from A's root, makes a fresh pipe under A's root's own holder row.
        const { lane: c } = await laneOfA()
        const fresh = await c.run<OpenResult>(RelayLaneOp.OPEN, 0, {
          text: "p",
          rights: READ,
          ...NONBLOCK,
        })
        expect(fresh.errno).toBe(SUCCESS)
        expect(createdFifos).toHaveLength(2)
        expect(registries.get(LANES_ROOT)!.enrolledPids()).toContain(KERNEL_FIFO_HOLDER_PID)
        expect(holderRow()).not.toContain(KERNEL_FIFO_HOLDER_PID)
        const next = openLane(a, "p", { rights: WRITE, ...NONBLOCK })
        expect(next.errno).toBe(SUCCESS)
        expect(writeText(a, next.fd, "fresh")).toBe(SUCCESS)
        expect(await c.run<ReadResult>(RelayLaneOp.READ, fresh.fd, { count: 16 })).toEqual({
          errno: SUCCESS,
          text: "fresh",
        })
      },
      { fifos: true, foreignRoot: true },
    )
  },
  TEST_CAP_MS,
)

test(
  "a poll in one root wakes when a writer in the FIFO's creator root writes",
  async () => {
    await withRelayLanes(
      async ({ b, mkfifo, laneOfA }) => {
        expect(mkfifo("p")).toBe(SUCCESS)
        const theirReader = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
          text: "p",
          rights: READ,
          ...NONBLOCK,
        })
        expect(theirReader.errno).toBe(SUCCESS)
        const { lane: c } = await laneOfA()
        const reader = await c.run<OpenResult>(RelayLaneOp.OPEN, 0, {
          text: "p",
          rights: READ,
          ...NONBLOCK,
        })
        const writer = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, { text: "p", rights: WRITE })
        expect([reader.errno, writer.errno]).toEqual([SUCCESS, SUCCESS])
        // A writer is open and nothing is buffered: C's poll waits.
        let settled = false
        const { reply } = await c.post<PollResult>(RelayLaneOp.POLL, reader.fd)
        void reply.then(() => (settled = true))
        await blockedWindow()
        expect(settled).toBe(false)
        expect(await b.run(RelayLaneOp.WRITE, writer.fd, { text: "w" })).toEqual({
          errno: SUCCESS,
          written: 1,
        })
        expect(await reply).toEqual({ errno: SUCCESS, events: [EVENTTYPE_FD_READ] })
        expect(await c.run<ReadResult>(RelayLaneOp.READ, reader.fd, { count: 16 })).toEqual({
          errno: SUCCESS,
          text: "w",
        })
      },
      { fifos: true, foreignRoot: true },
    )
  },
  TEST_CAP_MS,
)

test(
  "a CREATE whose opener was signalled refunds its root's charge and leaves only the holder row",
  async () => {
    await withRelayLanes(
      async (lanes) => {
        const { mkfifo, createdFifos, unmapped, directories, registries, faults, retireB } = lanes
        expect(mkfifo("p")).toBe(SUCCESS)
        const { opened, returnedWhileHeld } = await abandonFifoCreate(lanes, "p")
        expect(opened.errno).toBe(EINTR)
        expect(returnedWhileHeld).toBe(true)
        expect(createdFifos).toHaveLength(1)
        // The kernel let the pipe go: B's root is charged for nothing.
        await eventually(() => unmapped.length, 1)
        expect(await directories.unmapped(B_ROOT_DIRECTORY)).toBe(true)
        // The adopted root keeps its row for its next FIFO pipe, and holds no pipe for it, so its
        // retirement collects the row at once.
        const holderRow = () => registries.get(B_ROOT)!.enrolledPids()
        expect(holderRow()).toContain(KERNEL_FIFO_HOLDER_PID)
        retireB()
        expect(holderRow()).not.toContain(KERNEL_FIFO_HOLDER_PID)
        expect(faults).toEqual([])
      },
      { fifos: true, foreignRoot: true },
    )
  },
  TEST_CAP_MS,
)
