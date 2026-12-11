import { expect, test } from "bun:test"
import type { PipeRing } from "../core/filesystem.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import { ResourceKind } from "../proc/owner/resource-kind.js"
import { VfsEngine } from "../vfs/engine.js"
import {
  HeldEndpointKind,
  type EndpointHoldHooks,
  type EndpointRetirement,
  type HeldPipeRing,
} from "../vfs/kernel/endpoint-holds.js"
import { ForkExitMode } from "../vfs/kernel/fork-exit-mode.js"
import { FsContextTable, SharedSlotTableWriter, slotTableByteLength } from "../vfs/kernel/index.js"
import type { StageContextResult } from "../vfs/kernel/process-table.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import { ROOT_CALLER } from "../vfs/types.js"

// A child's ring references come from the parent's holds as they stood at the clone. The parent
// can close its last slot of a cloned end while the kernel reserves the child's references; the
// child still holds every end it cloned, and the parent's reference goes only after the child's
// is held. A record whose inheritance fails gives back the references it already took. A Phase 1
// fork child exits with its parent, so it borrows the parent's references and takes none; its exec
// successor takes its own only for the ends it keeps by slot.

const PARENT = 10
const CHILD = 11
const CHILD_PID = 77
/** Fork child exec successors, which run for the fork child's task; a retired one is not reused. */
const SUCCESSOR = 12
const KEEPING_SUCCESSOR = 13
/** The authority tag a fork child is entered under. */
const FORK_TAG = 1
const INSTALLER = PARENT
const SLOT_CAPACITY = 16

interface Reservation {
  readonly source: HeldPipeRing
  readonly pid: number
  readonly holdId: bigint
  resolve(): void
  reject(error: Error): void
}

/** Hooks that record what the kernel asks for, and hold each reservation until the test lets go. */
function recordingHooks(events: string[]) {
  const reservations: Reservation[] = []
  const retired: EndpointRetirement[] = []
  const ended: bigint[] = []
  const hooks: EndpointHoldHooks = {
    holdsEndpoints: () => true,
    retire: (retirement) => {
      retired.push(retirement)
      const end = retirement.kind === HeldEndpointKind.PIPE_RING ? retirement.direction : "terminal"
      void retirement.unpinned.then(() => events.push(`unpinned:${end}`))
    },
    ended: (holdId) => ended.push(holdId),
    inherit: (source, pid, holdId) => {
      const { promise, resolve, reject } = Promise.withResolvers<Omit<PipeRing, "directoryWake">>()
      reservations.push({
        source,
        pid,
        holdId,
        resolve: () => {
          events.push(`reserved:${source.direction}`)
          resolve({ ...source.ring, slot: source.ring.slot + 1 })
        },
        reject,
      })
      return promise
    },
  }
  return { hooks, reservations, retired, ended }
}

function ring(pipeId: string, slot: number) {
  return {
    ring: { pipeId, pid: INSTALLER, slot, incarnation: 1, directoryWake: true },
    installer: INSTALLER,
  }
}

/** A parent with both ends of one pipe installed, each end's ring held. */
async function parentWithPipe(hooks: EndpointHoldHooks) {
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver: new TmpfsDriver({ rootMode: 0o755 }), type: "tmpfs" })
  const table = new FsContextTable(engine, { endpointHolds: hooks })
  const parent = table.createProcess({
    context: PARENT,
    caller: ROOT_CALLER,
    task: { taskPid: PARENT },
    slotTable: new SharedSlotTableWriter(new SharedArrayBuffer(slotTableByteLength(SLOT_CAPACITY))),
  })
  const [read, write] = parent.fds.installPipe({
    cloexec: false,
    readBase: RIGHT_FD_READ,
    writeBase: RIGHT_FD_WRITE,
    rings: [ring("p", 0), ring("p", 1)],
  })
  return { table, parent, read, write }
}

/** Let the kernel's awaits run. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 8; turn++) await Promise.resolve()
}

test("a parent's close during inheritance leaves the child every end it cloned", async () => {
  const events: string[] = []
  const { hooks, reservations, retired } = recordingHooks(events)
  const { table, parent, read, write } = await parentWithPipe(hooks)
  const writeOfd = parent.fds.require(write).ofd
  const spawned = table.spawnProcess(PARENT, CHILD, [read, write], 0, { taskPid: CHILD_PID })
  await settle()
  expect(reservations).toHaveLength(1)
  // The parent's last slot of the write end goes while the read end's reservation is in flight.
  parent.fds.close(write)
  expect(retired.map((retirement) => retirement.holdId)).toHaveLength(1)
  reservations[0]!.resolve()
  await settle()
  // The child's write reservation was taken from the parent's hold as it stood at the clone.
  expect(reservations).toHaveLength(2)
  expect(reservations[1]!.source.direction).toBe("write")
  expect(events).not.toContain("unpinned:write")
  reservations[1]!.resolve()
  expect(await spawned).toEqual([0, 1])
  await settle()
  // The parent's reference goes after the child's is held, never before.
  expect(events).toEqual(["reserved:read", "reserved:write", "unpinned:write"])
  const child = table.getProcess(CHILD)!
  expect(child.fds.holdsRing(writeOfd)).toBe(true)
  expect(child.fds.holdsRing(child.fds.require(0).ofd)).toBe(true)
})

test("a spawned child whose inheritance fails gives back the references it took", async () => {
  const events: string[] = []
  const { hooks, reservations, retired, ended } = recordingHooks(events)
  const { table, read, write } = await parentWithPipe(hooks)
  const spawned = table
    .spawnProcess(PARENT, CHILD, [read, write], 0, { taskPid: CHILD_PID })
    .catch((error: unknown) => error)
  await settle()
  reservations[0]!.resolve()
  await settle()
  reservations[1]!.reject(new Error("the pipe is gone"))
  expect(await spawned).toBeInstanceOf(Error)
  await settle()
  // The read reservation the child took goes back to the pipe, not only out of the relay's map.
  const taken = reservations[0]!
  expect(retired.map((retirement) => retirement.holdId)).toEqual([taken.holdId])
  expect(retired[0]!.kind).toBe(HeldEndpointKind.PIPE_RING)
  expect(ended).not.toContain(taken.holdId)
})

/** The fds a staged table reports as endpoints: those it holds a ring reference of its own for. */
function endpointFds(staged: StageContextResult): number[] {
  return staged.vfsEntries
    .filter((entry) => entry.resource === ResourceKind.ENDPOINT)
    .map((entry) => entry.fd)
}

test("an ordinary fork borrows its parent's references: it reserves none, and releases none", async () => {
  const { hooks, reservations, retired, ended } = recordingHooks([])
  const { table, parent, write } = await parentWithPipe(hooks)
  const writeOfd = parent.fds.require(write).ofd
  const entered = table.enterForkChild(PARENT, parent.incarnation, CHILD, CHILD_PID, FORK_TAG)
  const child = table.getProcess(CHILD)!
  // The fork child reaches the end through the parent's ring, with no reservation of its own.
  expect(child.fds.holdsRing(writeOfd)).toBe(true)
  child.fds.close(write)
  await table.exitForkChild(entered.childContextKey, ForkExitMode.EXIT)
  await settle()
  expect(reservations).toHaveLength(0)
  expect(retired).toHaveLength(0)
  expect(ended).toHaveLength(0)
  expect(parent.fds.holdsRing(writeOfd)).toBe(true)
})

test("a fork child's exec reserves only the ends it keeps by slot", async () => {
  const { hooks, reservations, retired } = recordingHooks([])
  const { table, parent, write } = await parentWithPipe(hooks)
  const entered = table.enterForkChild(PARENT, parent.incarnation, CHILD, CHILD_PID, FORK_TAG)
  const stage = (childContext: number, endpoints?: readonly number[]) =>
    table.stageContext({
      parentContextKey: entered.childContextKey,
      childContext,
      sameTask: true,
      ...(endpoints === undefined ? {} : { endpointFds: endpoints }),
      port: 0,
    })
  // pipe; fork; dup2; exec: the successor's bindings carry both ends by ring transfer.
  expect(endpointFds(await stage(SUCCESSOR))).toEqual([])
  expect(reservations).toHaveLength(0)
  await table.retireContext(SUCCESSOR)
  await settle()
  expect(retired).toHaveLength(0)
  // An exec that keeps the write end by slot reserves it alone, for the fork child's task, from
  // the parent's hold.
  const keeping = stage(KEEPING_SUCCESSOR, [write])
  await settle()
  expect(
    reservations.map((reservation) => [reservation.source.direction, reservation.pid]),
  ).toEqual([["write", CHILD_PID]])
  reservations[0]!.resolve()
  expect(endpointFds(await keeping)).toEqual([write])
})
