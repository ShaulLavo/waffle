import { expect, test } from "bun:test"
import { EAGAIN, EINVAL, ENXIO, SUCCESS } from "../core/control/errno.js"
import { ResourceKind } from "../proc/owner/resource-kind.js"
import {
  RIGHT_FD_FDSTAT_SET_FLAGS,
  RIGHT_FD_READ,
  RIGHT_FD_WRITE,
  RIGHT_POLL_FD_READWRITE,
} from "../core/rights.js"
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js"
import { VfsOpcode } from "../vfs/transport/lane-layout.js"
import {
  RelayControl,
  RelayLaneOp,
  openLane,
  type OpenResult,
  type ProcessAttempt,
  type RelayLaneRequest,
} from "./fixtures/relay-lane-ops.js"
import {
  blockedWindow,
  HANG_CAP_MS,
  readRemoteEventually,
  readText,
  TEST_CAP_MS,
  tryReadA,
  withRelayLanes,
  writeText,
  type ReadResult,
  type RelayLanes,
  type RemoteLane,
  type WriteResult,
} from "./fixtures/relay-lanes.js"
import type { KernelLane } from "./fixtures/kernel-lane.js"

// FIFO opens through the fs kernel, between two lanes in separate realms: lane A on the test's
// thread, lane B in a Worker. The page makes one pipe per FIFO while it has ends, every end is
// served through the kernel's relay, and the open rules are POSIX's. Making a pipe asks the page,
// which is the test's thread, so lane A, whose calls block that thread, never makes the first open:
// lane B does, and A opens once the page has made the pipe.
const READ = RIGHT_FD_READ | RIGHT_POLL_FD_READWRITE
const WRITE = RIGHT_FD_WRITE | RIGHT_POLL_FD_READWRITE
const NONBLOCK = { fdflags: FDFLAG_NONBLOCK }
/** Where a lane's `fd_fdstat_get` writes, clear of the fixture's own buffers. */
const FDSTAT = 1024

function replaceAtRead(lanes: RelayLanes, source: number, target: number): ReadResult {
  const { a, sharedFs, identity, control } = lanes
  const sibling = new VfsRuntimeClient(sharedFs.connectSibling(identity))
  const client = a.fs.client
  const invoke = client.invokeSync.bind(client)
  client.invokeSync = (opcode, ...args) => {
    if (opcode === VfsOpcode.ENDPOINT_IO) {
      client.invokeSync = invoke
      sibling.client.dup2Sync(source, target)
      // Only a blocking read that would park checks this signal. It returns EINTR
      // instead of hanging the test if it kept the displaced reader's flags.
      lanes.signalB()
    }
    return invoke(opcode, ...args)
  }
  try {
    return readText(a, target, 4)
  } finally {
    client.invokeSync = invoke
    Atomics.store(control, RelayControl.INTERRUPT, 0)
    sibling.dispose()
    sharedFs.detachSibling(sibling.connection)
  }
}

test(
  "a FIFO replaced before the first transfer uses the nonblocking replacement's flags",
  async () => {
    await withRelayLanes(
      async (lanes) => {
        const { a, b, mkfifo } = lanes
        expect(mkfifo("first")).toBe(SUCCESS)
        expect(mkfifo("next")).toBe(SUCCESS)
        // Both writers stay open. Only the original FIFO has a byte available.
        const rights = READ | WRITE
        const first = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, { text: "first", rights })
        const next = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
          text: "next",
          rights,
          ...NONBLOCK,
        })
        expect([first.errno, next.errno]).toEqual([SUCCESS, SUCCESS])
        expect(writeText(a, first.fd, "a")).toBe(SUCCESS)
        const target = a.wasi.descriptors.dup(first.fd)
        expect(fdflags(a, target)).toBe(0)
        expect(fdflags(a, next.fd)).toBe(FDFLAG_NONBLOCK)
        const result = replaceAtRead(lanes, next.fd, target)
        expect(fdflags(a, target)).toBe(FDFLAG_NONBLOCK)
        expect(tryReadA(a, first.fd)).toBe("a")
        expect(result).toEqual({ errno: EAGAIN, text: "" })
        expect(writeText(a, next.fd, "b")).toBe(SUCCESS)
        expect(readText(a, target, 4)).toEqual({ errno: SUCCESS, text: "b" })
      },
      { fifos: true },
    )
  },
  TEST_CAP_MS,
)

test(
  "a writer meets a reader parked on another lane, and the reader sees its bytes then EOF",
  async () => {
    await withRelayLanes(
      async ({ a, b, mkfifo, createdFifos, unmapped }) => {
        expect(mkfifo("p")).toBe(SUCCESS)
        // B's blocking reader parks until a writer arrives.
        const parked = b.run<OpenResult>(RelayLaneOp.OPEN, 0, { text: "p", rights: READ })
        let settled = false
        void parked.then(() => (settled = true))
        await eventuallyLength(createdFifos, 1)
        await blockedWindow()
        expect(settled).toBe(false)
        // A reader is registered, so A's blocking writer does not park.
        const writer = openLane(a, "p", { rights: WRITE })
        expect(writer.errno).toBe(SUCCESS)
        const reader = await parked
        expect(reader.errno).toBe(SUCCESS)
        expect(writeText(a, writer.fd, "hello")).toBe(SUCCESS)
        expect(a.call("fd_close", writer.fd)).toBe(SUCCESS)
        expect(await b.run<ReadResult>(RelayLaneOp.READ, reader.fd, { count: 16 })).toEqual({
          errno: SUCCESS,
          text: "hello",
        })
        expect(await b.run<ReadResult>(RelayLaneOp.READ, reader.fd, { count: 16 })).toEqual({
          errno: SUCCESS,
          text: "",
        })
        expect(createdFifos).toHaveLength(1)
        expect(await b.run(RelayLaneOp.CLOSE, reader.fd)).toEqual({ errno: SUCCESS })
        await eventuallyLength(unmapped, 1)
      },
      { fifos: true },
    )
  },
  TEST_CAP_MS,
)

test(
  "a nonblocking writer with no reader fails ENXIO and makes no pipe",
  async () => {
    await withRelayLanes(
      async ({ a, mkfifo, createdFifos }) => {
        expect(mkfifo("p")).toBe(SUCCESS)
        expect(openLane(a, "p", { rights: WRITE, ...NONBLOCK }).errno).toBe(ENXIO)
        expect(createdFifos).toHaveLength(0)
      },
      { fifos: true },
    )
  },
  TEST_CAP_MS,
)

test(
  "an O_RDWR end never parks and reads back what it wrote",
  async () => {
    await withRelayLanes(
      async ({ a, b, mkfifo, unmapped }) => {
        expect(mkfifo("p")).toBe(SUCCESS)
        const both = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
          text: "p",
          rights: READ | WRITE,
        })
        expect(both.errno).toBe(SUCCESS)
        expect(await b.run<WriteResult>(RelayLaneOp.WRITE, both.fd, { text: "loop" })).toEqual({
          errno: SUCCESS,
          written: 4,
        })
        expect(await b.run<ReadResult>(RelayLaneOp.READ, both.fd, { count: 16 })).toEqual({
          errno: SUCCESS,
          text: "loop",
        })
        // A reader opening now finds a writer there and does not park.
        const reader = openLane(a, "p", { rights: READ })
        expect(reader.errno).toBe(SUCCESS)
        expect(await b.run<WriteResult>(RelayLaneOp.WRITE, both.fd, { text: "two" })).toEqual({
          errno: SUCCESS,
          written: 3,
        })
        expect(readText(a, reader.fd, 16)).toEqual({ errno: SUCCESS, text: "two" })
        // Its last writer gone, the reader sees EOF; its own close then retires the pipe.
        expect(await b.run(RelayLaneOp.CLOSE, both.fd)).toEqual({ errno: SUCCESS })
        expect(readText(a, reader.fd, 16)).toEqual({ errno: SUCCESS, text: "" })
        expect(a.call("fd_close", reader.fd)).toBe(SUCCESS)
        await eventuallyLength(unmapped, 1)
      },
      { fifos: true },
    )
  },
  TEST_CAP_MS,
)

test(
  "a nonblocking FIFO end reads EAGAIN, and its O_NONBLOCK is its description's across a dup",
  async () => {
    await withRelayLanes(
      async ({ a, b, mkfifo }) => {
        expect(mkfifo("p")).toBe(SUCCESS)
        const held = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
          text: "p",
          rights: READ,
          ...NONBLOCK,
        })
        expect(held.errno).toBe(SUCCESS)
        const reader = openLane(a, "p", { rights: READ | RIGHT_FD_FDSTAT_SET_FLAGS, ...NONBLOCK })
        const writer = openLane(a, "p", { rights: WRITE, ...NONBLOCK })
        expect([reader.errno, writer.errno]).toEqual([SUCCESS, SUCCESS])
        expect(fdflags(a, reader.fd)).toBe(FDFLAG_NONBLOCK)
        expect(fdflags(a, writer.fd)).toBe(FDFLAG_NONBLOCK)
        // A writer is open and the pipe is empty: a nonblocking read returns rather than waits.
        expect(readText(a, reader.fd, 16)).toEqual({ errno: EAGAIN, text: "" })
        const copy = a.wasi.descriptors.dup(reader.fd)
        expect(copy).toBeGreaterThan(reader.fd)
        expect(a.call("fd_fdstat_set_flags", reader.fd, 0)).toBe(SUCCESS)
        expect(fdflags(a, copy)).toBe(0)
        expect(a.call("fd_fdstat_set_flags", copy, FDFLAG_NONBLOCK)).toBe(SUCCESS)
        expect(fdflags(a, reader.fd)).toBe(FDFLAG_NONBLOCK)
        expect(readText(a, reader.fd, 16)).toEqual({ errno: EAGAIN, text: "" })
        // Another open's description keeps its own flags.
        expect(fdflags(a, writer.fd)).toBe(FDFLAG_NONBLOCK)
        expect(await b.run<ReadResult>(RelayLaneOp.READ, held.fd, { count: 16 })).toEqual({
          errno: EAGAIN,
          text: "",
        })
      },
      { fifos: true },
    )
  },
  TEST_CAP_MS,
)

// In relay mode, a held reader asks the relay for bytes when its ring is empty. The relay delivers
// what the writers wrote and, once the last writer closes, ends delivery behind those bytes, until
// a pump sees a writer back and restarts it. A reader that meets that end while a newer writer is
// open must wait for the newer writer's bytes, never read end of file. A reader opened again while
// a writer holds the pipe puts it in relay mode. Lane B reads through the kernel, so the kernel
// decides between waiting and end of file; lane A's calls block the page's thread, so no pump runs
// while lane A opens the newer writer, and the test holds that thread until the kernel served the
// read.

/**
 * Post a read of `fd` on lane B and block the page's thread, as if lane A were in a long call, so
 * no pump runs until the kernel served the read: B was answered, or B's transfer found nothing to
 * move and waits. The read's reply, still to settle.
 */
async function readWithoutPump(
  b: RemoteLane,
  control: Int32Array,
  fd: number,
): Promise<{ readonly reply: Promise<ReadResult> }> {
  const served = Atomics.load(control, RelayControl.SERVED)
  const { reply } = await b.post<ReadResult>(RelayLaneOp.READ, fd, { count: 16 })
  expect(Atomics.wait(control, RelayControl.SERVED, served, HANG_CAP_MS)).not.toBe("timed-out")
  return { reply }
}

/**
 * Lane B's held reader, in relay mode, with one writer on lane A that wrote `a` and closed, so the
 * relay ends delivery behind `a`.
 */
async function readerPastFirstWriter(
  a: KernelLane,
  b: RemoteLane,
  fdflags: Partial<RelayLaneRequest>,
): Promise<number> {
  const first = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
    text: "p",
    rights: READ,
    ...NONBLOCK,
  })
  expect(first.errno).toBe(SUCCESS)
  const writer = openLane(a, "p", { rights: WRITE })
  expect(writer.errno).toBe(SUCCESS)
  expect(await b.run(RelayLaneOp.CLOSE, first.fd)).toEqual({ errno: SUCCESS })
  const reader = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
    text: "p",
    rights: READ,
    ...fdflags,
  })
  expect(reader.errno).toBe(SUCCESS)
  expect(writeText(a, writer.fd, "a")).toBe(SUCCESS)
  expect(a.call("fd_close", writer.fd)).toBe(SUCCESS)
  expect(await readRemoteEventually(b, reader.fd)).toEqual({ errno: SUCCESS, text: "a" })
  await blockedWindow()
  return reader.fd
}

test(
  "a nonblocking held reader sees no end of file while a second writer is open, and one after it closes",
  async () => {
    await withRelayLanes(
      async ({ a, b, control, mkfifo }) => {
        expect(mkfifo("p")).toBe(SUCCESS)
        const reader = await readerPastFirstWriter(a, b, NONBLOCK)
        const second = openLane(a, "p", { rights: WRITE, ...NONBLOCK })
        expect(second.errno).toBe(SUCCESS)
        const { reply } = await readWithoutPump(b, control, reader)
        expect(await reply).toEqual({ errno: EAGAIN, text: "" })
        expect(writeText(a, second.fd, "b")).toBe(SUCCESS)
        expect(await readRemoteEventually(b, reader)).toEqual({ errno: SUCCESS, text: "b" })
        expect(a.call("fd_close", second.fd)).toBe(SUCCESS)
        expect(await readRemoteEventually(b, reader)).toEqual({ errno: SUCCESS, text: "" })
        expect(await b.run(RelayLaneOp.CLOSE, reader)).toEqual({ errno: SUCCESS })
      },
      { fifos: true },
    )
  },
  TEST_CAP_MS,
)

test(
  "a blocking held reader waits through a writer's close for the next writer's bytes",
  async () => {
    await withRelayLanes(
      async ({ a, b, control, mkfifo }) => {
        expect(mkfifo("p")).toBe(SUCCESS)
        const reader = await readerPastFirstWriter(a, b, {})
        const second = openLane(a, "p", { rights: WRITE, ...NONBLOCK })
        expect(second.errno).toBe(SUCCESS)
        let settled: ReadResult | undefined
        const { reply } = await readWithoutPump(b, control, reader)
        void reply.then((result) => (settled = result))
        await blockedWindow()
        expect(settled).toBeUndefined()
        expect(writeText(a, second.fd, "b")).toBe(SUCCESS)
        expect(await reply).toEqual({ errno: SUCCESS, text: "b" })
        expect(a.call("fd_close", second.fd)).toBe(SUCCESS)
        expect(await b.run<ReadResult>(RelayLaneOp.READ, reader, { count: 16 })).toEqual({
          errno: SUCCESS,
          text: "",
        })
        expect(await b.run(RelayLaneOp.CLOSE, reader)).toEqual({ errno: SUCCESS })
      },
      { fifos: true },
    )
  },
  TEST_CAP_MS,
)

/** POSIX's `PIPE_BUF`: a FIFO write of at most this many bytes is never interleaved with another. */
const PIPE_BUF = 4096

test(
  "writes of PIPE_BUF bytes from writers in two realms arrive whole",
  async () => {
    await withRelayLanes(
      async ({ a, b, mkfifo }) => {
        expect(mkfifo("p")).toBe(SUCCESS)
        const reader = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
          text: "p",
          rights: READ,
          ...NONBLOCK,
        })
        const theirs = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, { text: "p", rights: WRITE })
        const ours = openLane(a, "p", { rights: WRITE, ...NONBLOCK })
        expect([reader.errno, theirs.errno, ours.errno]).toEqual([SUCCESS, SUCCESS, SUCCESS])
        const rounds = 4
        // Each round B's write runs in its Worker while A writes on this thread.
        for (let round = 0; round < rounds; round++) {
          const pending = b.run<WriteResult>(RelayLaneOp.WRITE, theirs.fd, {
            text: "b".repeat(PIPE_BUF),
          })
          expect(writeText(a, ours.fd, "a".repeat(PIPE_BUF))).toBe(SUCCESS)
          expect(await pending).toEqual({ errno: SUCCESS, written: PIPE_BUF })
        }
        let text = ""
        while (text.length < rounds * 2 * PIPE_BUF) {
          const read = await b.run<ReadResult>(RelayLaneOp.READ, reader.fd, { count: PIPE_BUF })
          expect(read.errno).toBe(SUCCESS)
          text += read.text
        }
        const blocks = Array.from({ length: rounds * 2 }, (_, index) =>
          text.slice(index * PIPE_BUF, (index + 1) * PIPE_BUF),
        )
        const whole = blocks.filter((block) => /^(a+|b+)$/.test(block))
        expect(whole).toHaveLength(rounds * 2)
        expect(blocks.filter((block) => block.startsWith("a"))).toHaveLength(rounds)
      },
      { fifos: true },
    )
  },
  TEST_CAP_MS,
)

/** The descriptor's fdflags, as `fd_fdstat_get` reports them. */
function fdflags(lane: KernelLane, fd: number): number {
  expect(lane.call("fd_fdstat_get", fd, FDSTAT)).toBe(SUCCESS)
  return new DataView(lane.memory.buffer).getUint16(FDSTAT + 2, true)
}

async function eventuallyLength(list: readonly unknown[], length: number): Promise<void> {
  const deadline = Date.now() + TEST_CAP_MS / 2
  while (list.length < length && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  expect(list).toHaveLength(length)
}

test(
  "truncating a FIFO by name never opens it",
  async () => {
    await withRelayLanes(
      async ({ mkfifo, truncate, createdFifos }) => {
        expect(mkfifo("p")).toBe(SUCCESS)
        // With no reader a writer open would park or fail ENXIO; truncate answers at once.
        expect(truncate("p", 0n)).toBe(EINVAL)
        expect(createdFifos).toHaveLength(0)
      },
      { fifos: true },
    )
  },
  TEST_CAP_MS,
)

test(
  "spawn and exec carry a FIFO end as its kernel slot",
  async () => {
    await withRelayLanes(
      async ({ a, b, mkfifo }) => {
        // A's stdio are host streams B could not export either: only the FIFO end is left.
        for (const fd of [0, 1, 2]) expect(a.call("fd_close", fd)).toBe(SUCCESS)
        expect(mkfifo("p")).toBe(SUCCESS)
        const both = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
          text: "p",
          rights: READ | WRITE,
        })
        expect(both.errno).toBe(SUCCESS)
        // Each attempt carries the FIFO end as an endpoint token, beside the root's directory.
        const spawned = await b.run<ProcessAttempt>(RelayLaneOp.SPAWN, both.fd)
        expect(spawned).toMatchObject({ errno: SUCCESS, posted: 0 })
        expect(spawned.resources).toContain(ResourceKind.ENDPOINT)
        const execed = await b.run<ProcessAttempt>(RelayLaneOp.EXEC, both.fd)
        expect(execed).toMatchObject({ errno: SUCCESS, posted: 1 })
        expect(execed.resources).toContain(ResourceKind.ENDPOINT)
        // A spawn that names the end as one of the child's fds carries it the same way.
        const named = await b.run<ProcessAttempt>(RelayLaneOp.SPAWN, both.fd, { legacy: true })
        expect(named).toMatchObject({ errno: SUCCESS, posted: 0 })
        expect(named.resources).toContain(ResourceKind.ENDPOINT)
      },
      { fifos: true },
    )
  },
  TEST_CAP_MS,
)
