import { expect, test } from "bun:test"
import { EAGAIN, EPIPE, SUCCESS } from "../core/control/errno.js"
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import { descriptorKernelFd, type Readiness } from "../core/descriptors.js"
import { RIGHT_FD_FDSTAT_SET_FLAGS } from "../core/rights.js"
import { ResourceKind } from "../proc/owner/resource-kind.js"
import { LaneKernel } from "../proc/owner/kernel-lane.js"
import { ForkExitMode } from "../vfs/kernel/fork-exit-mode.js"
import {
  CHILD_FD,
  ClonePath,
  closed,
  execFromFork,
  FORK_PID,
  forked,
  importingLane,
  spawnKeeping,
  stageExec,
  SUCCESSOR_FD,
  written,
  type Spawned,
} from "./fixtures/endpoint-export-harness.js"
import {
  openLane,
  PIPE_READ_RIGHTS,
  PIPE_WRITE_RIGHTS,
  RelayLaneOp,
  type FdstatResult,
  type OpenResult,
} from "./fixtures/relay-lane-ops.js"
import {
  blockedWindow,
  HANG_CAP_MS,
  readRemoteEventually,
  TEST_CAP_MS,
  withRelayLanes,
  writeText,
  type ReadResult,
  type RelayLanes,
  type RemoteLane,
} from "./fixtures/relay-lanes.js"

// A FIFO end crosses into a spawned child, an exec successor and a fork child by its kernel slot,
// as a relayed pipe end does. Every copy is a reference to the one open file description, which
// holds the end's reservation on the FIFO's pipe, so the FIFO's reader and writer counts never
// change as the end crosses: the other side sees end of file, or EPIPE, only when the last copy in
// any process closes. Lane B, another process, holds the other side; lane A opens the end that
// crosses and closes its own copy first.

const FIFO = { fifos: true, foreignRoot: true } as const
const NONBLOCK = FDFLAG_NONBLOCK

/** Which of lane A's FIFO ends crosses into the other process. */
const Crossing = { WRITER: "writer", READER: "reader" } as const
type Crossing = (typeof Crossing)[keyof typeof Crossing]

/** Lane A's end that crosses, and what lane B, across the FIFO, sees of it. */
interface CrossingEnd {
  /** Lane A's descriptor for the end. */
  readonly fd: number
  /** The rights a lane in another process binds the end with. */
  readonly rights: bigint
  /** Bytes cross the FIFO through `lane`'s copy of the end at `fd`. */
  transfers(lane: RemoteLane, fd: number, text: string): Promise<void>
  /** Lane B still sees the end open: no end of file, no hangup. */
  stillOpen(): Promise<void>
  /** Lane B sees the end's last close: end of file for a writer, EPIPE for a reader. */
  lastClosed(): Promise<void>
  /** Lane B closes its own end across the FIFO. */
  closeFar(): Promise<void>
  /** `lane`'s copy at `fd` sees lane B's close: EPIPE for a writer, end of file for a reader. */
  farClosed(lane: RemoteLane, fd: number): Promise<void>
}

/** Lane A's end may also set the description's status flags, which every copy shares. */
const SET_FLAGS = RIGHT_FD_FDSTAT_SET_FLAGS

/** Make FIFO `p` with lane B on the far side and lane A holding the end `crossing` names. */
async function crossingEnd(lanes: RelayLanes, crossing: Crossing): Promise<CrossingEnd> {
  const { a, b, mkfifo } = lanes
  expect(mkfifo("p")).toBe(SUCCESS)
  // Lane B opens first, so the page makes the FIFO's pipe without waiting on lane A's thread.
  const far = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
    text: "p",
    rights: PIPE_READ_RIGHTS,
    fdflags: NONBLOCK,
  })
  expect(far.errno).toBe(SUCCESS)
  if (crossing === Crossing.WRITER) {
    const writer = openLane(a, "p", { rights: PIPE_WRITE_RIGHTS | SET_FLAGS, fdflags: NONBLOCK })
    expect(writer.errno).toBe(SUCCESS)
    return writerCrossing(b, far.fd, writer.fd)
  }
  const reader = openLane(a, "p", { rights: PIPE_READ_RIGHTS | SET_FLAGS, fdflags: NONBLOCK })
  expect(reader.errno).toBe(SUCCESS)
  const farWriter = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
    text: "p",
    rights: PIPE_WRITE_RIGHTS,
    fdflags: NONBLOCK,
  })
  expect(farWriter.errno).toBe(SUCCESS)
  // Lane A's reader is now the FIFO's only one.
  expect(await closed(b, far.fd)).toEqual({ errno: SUCCESS })
  return readerCrossing(b, farWriter.fd, reader.fd)
}

function writerCrossing(b: RemoteLane, farReader: number, fd: number): CrossingEnd {
  return {
    fd,
    rights: PIPE_WRITE_RIGHTS,
    async transfers(lane, laneFd, text) {
      expect(await written(lane, laneFd, text)).toEqual({ errno: SUCCESS, written: text.length })
      expect(await readRemoteEventually(b, farReader)).toEqual({ errno: SUCCESS, text })
    },
    async stillOpen() {
      await blockedWindow()
      const read = await b.run<ReadResult>(RelayLaneOp.READ, farReader, { count: 16 })
      expect(read.errno).toBe(EAGAIN)
    },
    async lastClosed() {
      expect(await readRemoteEventually(b, farReader)).toEqual({ errno: SUCCESS, text: "" })
    },
    async closeFar() {
      expect(await closed(b, farReader)).toEqual({ errno: SUCCESS })
    },
    async farClosed(lane, fd) {
      expect(await writeUntilRefused(lane, fd)).toBe(EPIPE)
    },
  }
}

function readerCrossing(b: RemoteLane, farWriter: number, fd: number): CrossingEnd {
  return {
    fd,
    rights: PIPE_READ_RIGHTS,
    async transfers(lane, laneFd, text) {
      expect(await written(b, farWriter, text)).toEqual({ errno: SUCCESS, written: text.length })
      expect(await readRemoteEventually(lane, laneFd)).toEqual({ errno: SUCCESS, text })
    },
    async stillOpen() {
      await blockedWindow()
      const readiness = await b.run<Readiness>(RelayLaneOp.READINESS, farWriter)
      expect(readiness).toMatchObject({ writable: true, hangup: false })
    },
    async lastClosed() {
      expect(await writeUntilRefused(b, farWriter)).toBe(EPIPE)
    },
    async closeFar() {
      expect(await closed(b, farWriter)).toEqual({ errno: SUCCESS })
    },
    async farClosed(lane, fd) {
      expect(await readRemoteEventually(lane, fd)).toEqual({ errno: SUCCESS, text: "" })
    },
  }
}

/** Write one byte to `fd` until the write fails, or the hang cap passes: the errno. */
async function writeUntilRefused(lane: RemoteLane, fd: number): Promise<number> {
  const deadline = Date.now() + HANG_CAP_MS
  for (;;) {
    const result = await written(lane, fd, "x")
    if (result.errno !== SUCCESS || Date.now() >= deadline) return result.errno
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** Lane A's crossing end, and a spawned child staged by `path` that keeps its slot. */
async function parentAndChild(
  lanes: RelayLanes,
  crossing: Crossing,
  path: ClonePath = ClonePath.EXACT,
): Promise<{ readonly end: CrossingEnd; readonly child: Spawned }> {
  const end = await crossingEnd(lanes, crossing)
  const slot = descriptorKernelFd(lanes.a.wasi.descriptors.get(end.fd)!)!
  const child = await spawnKeeping(lanes.sharedFs, lanes.identity, slot, path)
  return { end, child }
}

for (const crossing of Object.values(Crossing)) {
  for (const path of Object.values(ClonePath)) {
    test(
      `a spawned child keeps a FIFO ${crossing} open after its parent closes it (${path})`,
      async () => {
        await withRelayLanes(async (lanes) => {
          const { end, child } = await parentAndChild(lanes, crossing, path)
          try {
            const c = await importingLane(lanes, child.identity, child.slot, CHILD_FD, end.rights)
            expect(lanes.a.call("fd_close", end.fd)).toBe(SUCCESS)
            await end.transfers(c, CHILD_FD, "hi")
            await end.stillOpen()
            // The child's copy is the last one.
            expect(await closed(c, CHILD_FD)).toEqual({ errno: SUCCESS })
            await end.lastClosed()
          } finally {
            await child.release()
          }
        }, FIFO)
      },
      TEST_CAP_MS,
    )
  }

  test(
    `an exec successor keeps a FIFO ${crossing} its source imported`,
    async () => {
      await withRelayLanes(async (lanes) => {
        const { end, child } = await parentAndChild(lanes, crossing)
        try {
          const c = await importingLane(lanes, child.identity, child.slot, CHILD_FD, end.rights)
          expect(lanes.a.call("fd_close", end.fd)).toBe(SUCCESS)
          const exec = await stageExec(lanes.sharedFs, child.identity, end.rights)
          await exec.staging.publish(exec.successor)
          // The source image's close goes with the exec; the successor's copy remains.
          expect(await closed(c, CHILD_FD)).toEqual({ errno: SUCCESS })
          await end.stillOpen()
          const d = await importingLane(lanes, exec.identity, exec.slot, SUCCESSOR_FD, end.rights)
          await end.transfers(d, SUCCESSOR_FD, "ex")
          expect(await closed(d, SUCCESSOR_FD)).toEqual({ errno: SUCCESS })
          await end.lastClosed()
        } finally {
          await child.release()
        }
      }, FIFO)
    },
    TEST_CAP_MS,
  )

  test(
    `a FIFO ${crossing} in a spawned child sees the far side close first`,
    async () => {
      await withRelayLanes(async (lanes) => {
        const { end, child } = await parentAndChild(lanes, crossing)
        try {
          const c = await importingLane(lanes, child.identity, child.slot, CHILD_FD, end.rights)
          expect(lanes.a.call("fd_close", end.fd)).toBe(SUCCESS)
          await end.transfers(c, CHILD_FD, "hi")
          await end.closeFar()
          await end.farClosed(c, CHILD_FD)
        } finally {
          await child.release()
        }
      }, FIFO)
    },
    TEST_CAP_MS,
  )

  test(
    `a discarded exec successor gives back its copy of a FIFO ${crossing}`,
    async () => {
      await withRelayLanes(async (lanes) => {
        const { end, child } = await parentAndChild(lanes, crossing)
        try {
          const c = await importingLane(lanes, child.identity, child.slot, CHILD_FD, end.rights)
          expect(lanes.a.call("fd_close", end.fd)).toBe(SUCCESS)
          const exec = await stageExec(lanes.sharedFs, child.identity, end.rights)
          await exec.staging.discard(exec.successor)
          // Only the source's copy is left: its close is the last one.
          await end.stillOpen()
          expect(await closed(c, CHILD_FD)).toEqual({ errno: SUCCESS })
          await end.lastClosed()
        } finally {
          await child.release()
        }
      }, FIFO)
    },
    TEST_CAP_MS,
  )

  test(
    `an exec drops a close-on-exec FIFO ${crossing}, so its source's close is the last`,
    async () => {
      await withRelayLanes(async (lanes) => {
        const { end, child } = await parentAndChild(lanes, crossing)
        try {
          const c = await importingLane(lanes, child.identity, child.slot, CHILD_FD, end.rights)
          expect(lanes.a.call("fd_close", end.fd)).toBe(SUCCESS)
          expect(await c.run(RelayLaneOp.CLOEXEC, CHILD_FD)).toEqual({ errno: SUCCESS })
          // The exec clones the whole table, as a legacy exec does, and drops close-on-exec slots.
          const staged = await child.kernel.stageContext({
            parentContext: child.identity.contextKey,
            childContext: lanes.sharedFs.createIdentity().contextKey,
            sameTask: true,
          })
          const endpoints = staged.vfsEntries.filter(
            (entry) => entry.resource === ResourceKind.ENDPOINT,
          )
          expect(endpoints).toEqual([])
          expect(await closed(c, CHILD_FD)).toEqual({ errno: SUCCESS })
          await end.lastClosed()
        } finally {
          await child.release()
        }
      }, FIFO)
    },
    TEST_CAP_MS,
  )

  for (const path of Object.values(ClonePath)) {
    test(
      `a fork child of a child that imported a FIFO ${crossing} uses it and passes it to its exec (${path})`,
      async () => {
        await withRelayLanes(async (lanes) => {
          const { end, child } = await parentAndChild(lanes, crossing, path)
          try {
            const c = await importingLane(lanes, child.identity, child.slot, CHILD_FD, end.rights)
            expect(lanes.a.call("fd_close", end.fd)).toBe(SUCCESS)
            const forkKey = await forked(lanes, child, c)
            await end.transfers(c, CHILD_FD, "fk")
            const successor = await execFromFork(lanes, child, forkKey, path)
            expect(await c.run(RelayLaneOp.FORK_EXIT, 0)).toEqual({ errno: SUCCESS })
            const d = await importingLane(
              lanes,
              successor.identity,
              successor.slot,
              SUCCESSOR_FD,
              end.rights,
            )
            await end.transfers(d, SUCCESSOR_FD, "ex")
            // The forking image still holds the end: the successor's close is not the last.
            expect(await closed(d, SUCCESSOR_FD)).toEqual({ errno: SUCCESS })
            await end.stillOpen()
            expect(await closed(c, CHILD_FD)).toEqual({ errno: SUCCESS })
            await end.lastClosed()
          } finally {
            await child.release()
          }
        }, FIFO)
      },
      TEST_CAP_MS,
    )
  }
}

test(
  "a FIFO end's status flags are its description's, so a child sees its parent's O_NONBLOCK",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { end, child } = await parentAndChild(lanes, Crossing.WRITER)
      try {
        const c = await importingLane(lanes, child.identity, child.slot, CHILD_FD, end.rights)
        const flags = async () =>
          (await c.run<FdstatResult>(RelayLaneOp.FDSTAT, CHILD_FD)).fdflags & NONBLOCK
        // Lane A opened the end nonblocking, and the child's copy reads the same description.
        expect(await flags()).toBe(NONBLOCK)
        expect(lanes.a.call("fd_fdstat_set_flags", end.fd, 0)).toBe(SUCCESS)
        expect(await flags()).toBe(0)
        expect(lanes.a.call("fd_fdstat_set_flags", end.fd, NONBLOCK)).toBe(SUCCESS)
        expect(await flags()).toBe(NONBLOCK)
      } finally {
        await child.release()
      }
    }, FIFO)
  },
  TEST_CAP_MS,
)

test(
  "a fork child shares a FIFO end without a ring reference, so its close leaves the FIFO's",
  async () => {
    await withRelayLanes(async ({ a, b, sharedFs, identity, mkfifo }) => {
      expect(mkfifo("p")).toBe(SUCCESS)
      // Lane B, another process, opens first: the page makes the FIFO's pipe for it.
      const held = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
        text: "p",
        rights: PIPE_READ_RIGHTS,
        fdflags: NONBLOCK,
      })
      expect(held.errno).toBe(SUCCESS)
      const writer = openLane(a, "p", { rights: PIPE_WRITE_RIGHTS, fdflags: NONBLOCK })
      expect(writer.errno).toBe(SUCCESS)
      const spawnLane = sharedFs.openSpawnLane(() => {})
      const kernel = new LaneKernel(spawnLane.sab, spawnLane.ownerEpoch)
      try {
        const forkContext = sharedFs.createIdentity().contextKey
        const forkKey = await kernel.forkEnterChild(identity.laneId, forkContext, FORK_PID)
        a.wasi.descriptors.enterForkChild()
        expect(a.call("fd_close", writer.fd)).toBe(SUCCESS)
        await kernel.forkExitChild(identity.laneId, forkKey, ForkExitMode.EXIT)
        a.wasi.descriptors.exitForkChild()
        // The FIFO's writer reservation is the description's, which the parent still holds.
        expect(writeText(a, writer.fd, "ff")).toBe(SUCCESS)
        expect(await readRemoteEventually(b, held.fd)).toEqual({ errno: SUCCESS, text: "ff" })
        expect(a.call("fd_close", writer.fd)).toBe(SUCCESS)
        expect(await readRemoteEventually(b, held.fd)).toEqual({ errno: SUCCESS, text: "" })
      } finally {
        await sharedFs.fenceSpawnLane(spawnLane.laneId)
        sharedFs.releaseSpawnLane(spawnLane.laneId)
      }
    }, FIFO)
  },
  TEST_CAP_MS,
)
