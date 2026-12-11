import { expect, test } from "bun:test"
import { ExecStaging } from "../browser/process-broker/exec-staging.js"
import type { SharedFilesystem } from "../browser/shared-fs.js"
import { EAGAIN, SUCCESS } from "../core/control/errno.js"
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import { ProcessErrno } from "../core/control/errors.js"
import { descriptorKernelFd } from "../core/descriptors.js"
import { LaneKernel } from "../proc/owner/kernel-lane.js"
import { ForkExitMode } from "../vfs/kernel/fork-exit-mode.js"
import type { StageContextResult } from "../vfs/kernel/process-table.js"
import { ResourceKind } from "../proc/owner/resource-kind.js"
import { createWorkerProcessTransport, type WorkerDescriptorCodec } from "../proc/worker-client.js"
import { WorkerPipeBroker } from "../proc/worker-pipes.js"
import type { VfsIdentity } from "../vfs/runtime-bridge.js"
import {
  openLane,
  PIPE_READ_RIGHTS,
  PIPE_WRITE_RIGHTS,
  RelayLaneOp,
  type OpenResult,
} from "./fixtures/relay-lane-ops.js"
import {
  blockedWindow,
  eventually,
  readRemoteEventually,
  writeText,
  TEST_CAP_MS,
  tryReadA,
  withRelayLanes,
  type RelayLanes,
  type RemoteLane,
  type WriteResult,
} from "./fixtures/relay-lanes.js"

// A pipe end a lane reaches only through the kernel's relay travels into a spawned child or an
// exec successor as its kernel slot, and into a fork child with the rest of the table. The kernel
// gives a spawned child or exec successor a ring reference of its own, so the end stays open until
// every process that holds it has closed it. A fork child exits with its parent, so it uses the
// parent's. A FIFO end keeps its reservation on the description instead.

const CHILD_PID = 7001
/** The pid a fork of the spawned child runs as. */
const FORK_PID = 7002
/** The guest fd the child binds the inherited write end at. */
const CHILD_FD = 1
/** The guest fd the exec successor binds it at: its clone lands there, not at the source's fd. */
const SUCCESSOR_FD = 4

/**
 * How a slot reaches a new table: `EXACT` names the slots it keeps (`STAGE_CONTEXT` with
 * `sourceFds`, `cloneSelectedExact`), `LEGACY` clones by `SPAWN_FDS` for a spawn and the whole
 * table for an exec (`cloneForFork`), naming the slots its bindings keep (`endpointFds`), as the
 * process owner does.
 */
const ClonePath = { EXACT: "exact", LEGACY: "legacy" } as const
type ClonePath = (typeof ClonePath)[keyof typeof ClonePath]

interface Spawned {
  readonly identity: VfsIdentity
  /** The child's kernel slot for the parent's write end. */
  readonly slot: number
  /** The page's authority lane the child was staged on, which forks it. */
  readonly kernel: LaneKernel
  release(): Promise<void>
}

/** The one endpoint entry a staged table reports: the slot its ring reference is held for. */
function endpointSlot(staged: StageContextResult): number {
  const endpoints = staged.vfsEntries.filter((entry) => entry.resource === ResourceKind.ENDPOINT)
  expect(endpoints).toHaveLength(1)
  return endpoints[0]!.fd
}

/** Stage a child of `parent` that keeps the kernel slot `slot`, by `path`, and attach its lane. */
async function spawnKeeping(
  sharedFs: SharedFilesystem,
  parent: VfsIdentity,
  slot: number,
  path: ClonePath = ClonePath.EXACT,
): Promise<Spawned> {
  const spawnLane = sharedFs.openSpawnLane(() => {})
  const kernel = new LaneKernel(spawnLane.sab, spawnLane.ownerEpoch)
  const childContext = sharedFs.createIdentity().contextKey
  const task = { taskPid: CHILD_PID }
  // The clone reports as an endpoint: the child holds the ring of its own reference.
  const childSlot =
    path === ClonePath.LEGACY
      ? (await kernel.spawnFds(parent.contextKey, childContext, [slot], task))[0]!
      : endpointSlot(
          await kernel.stageContext({
            parentContext: parent.contextKey,
            childContext,
            task,
            sourceFds: [slot],
          }),
        )
  const attached = await sharedFs.attachSpawned(parent, {
    contextKey: childContext,
    cloned: true,
    parentContextKey: parent.contextKey,
    parentCaller: parent.caller,
    task,
  })
  attached.publish()
  return {
    identity: attached.identity as VfsIdentity,
    slot: childSlot,
    kernel,
    release: async () => {
      await sharedFs.fenceSpawnLane(spawnLane.laneId)
      sharedFs.releaseSpawnLane(spawnLane.laneId)
    },
  }
}

/** A lane of `identity` in a Worker, which binds the endpoint slot `slot` at guest fd `fd`. */
async function importingLane(
  lanes: RelayLanes,
  identity: VfsIdentity,
  slot: number,
  fd: number,
): Promise<RemoteLane> {
  const lane = await lanes.startLane(lanes.sharedFs.connect(identity))
  expect(
    await lane.run<{ errno: number }>(RelayLaneOp.IMPORT_ENDPOINT, slot, { target: fd }),
  ).toEqual({ errno: 0 })
  return lane
}

function written(lane: RemoteLane, fd: number, text: string): Promise<WriteResult> {
  return lane.run<WriteResult>(RelayLaneOp.WRITE, fd, { text })
}

function closed(lane: RemoteLane, fd: number): Promise<{ errno: number }> {
  return lane.run<{ errno: number }>(RelayLaneOp.CLOSE, fd)
}

/**
 * Stage, through the page's exec staging, the exec of `source` keeping the endpoint at
 * `CHILD_FD`, as its lane's codec described it: the successor's identity and its endpoint token.
 */
async function stageExec(sharedFs: SharedFilesystem, source: VfsIdentity) {
  const codec = {} as WorkerDescriptorCodec
  const staging = new ExecStaging(sharedFs, new WorkerPipeBroker(), { discard: () => codec })
  const transport = createWorkerProcessTransport({ pid: CHILD_PID, job: 1, cwd: "/" })
  const successor = {
    ...transport,
    bindings: [
      { fd: SUCCESSOR_FD, reference: 0, rightsBase: PIPE_WRITE_RIGHTS, rightsInheriting: 0n },
    ],
  }
  const described = { kind: ResourceKind.ENDPOINT, kernelFd: CHILD_FD }
  const staged = await staging.stage(
    successor,
    { ...transport, data: { filesystem: source } },
    [described],
    () => true,
  )
  // The token now names the successor's own clone of the slot.
  const token = staged.resources[0] as { readonly kind: string; readonly kernelFd: number }
  expect(token.kind).toBe(ResourceKind.ENDPOINT)
  const identity = (successor.data as { readonly filesystem: VfsIdentity }).filesystem
  return { staging, successor, identity, slot: token.kernelFd }
}

/** Lane A's pipe, its write end's slot, and a staged child that keeps that slot. */
async function parentAndChild(lanes: RelayLanes, path: ClonePath = ClonePath.EXACT) {
  const { read, write, controller } = lanes.pipe()
  const slot = descriptorKernelFd(lanes.a.wasi.descriptors.get(write)!)!
  const child = await spawnKeeping(lanes.sharedFs, lanes.identity, slot, path)
  return { read, write, controller, child }
}

/** Fork `child`'s lane `c` into a fork child running as `FORK_PID`: its context key. */
async function forked(lanes: RelayLanes, child: Spawned, c: RemoteLane): Promise<bigint> {
  const forkContext = lanes.sharedFs.createIdentity().contextKey
  const forkKey = await child.kernel.forkEnterChild(child.identity.laneId, forkContext, FORK_PID)
  expect(await c.run(RelayLaneOp.FORK_ENTER, 0)).toEqual({ errno: 0 })
  return forkKey
}

/**
 * The exec of fork child `forkKey` keeping the end at `slot`, by `path`, committed: the
 * successor's identity and its slot. The fork child retires with the commit, and its lane goes
 * back to the forking image.
 */
async function execFromFork(
  lanes: RelayLanes,
  child: Spawned,
  forkKey: bigint,
  path: ClonePath,
): Promise<{ readonly identity: VfsIdentity; readonly slot: number }> {
  const successorContext = lanes.sharedFs.createIdentity().contextKey
  const slot = endpointSlot(
    await child.kernel.stageContext({
      parentContextKey: forkKey,
      childContext: successorContext,
      sameTask: true,
      // The child's import moved its slot to the guest fd it binds.
      ...(path === ClonePath.EXACT ? { sourceFds: [CHILD_FD] } : { endpointFds: [CHILD_FD] }),
    }),
  )
  const attached = await lanes.sharedFs.attachSpawned(child.identity, {
    contextKey: successorContext,
    cloned: true,
    parentContextKey: Number(forkKey),
    parentCaller: child.identity.caller,
    task: { taskPid: FORK_PID },
    retiresChildContextKey: forkKey,
  })
  attached.publish()
  return { identity: attached.identity as VfsIdentity, slot }
}

test(
  "a spawned child imports a relayed pipe end by slot and holds it open on its own",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { a, mapped, unmapped } = lanes
      const { read, write, child } = await parentAndChild(lanes)
      try {
        const c = await importingLane(lanes, child.identity, child.slot, CHILD_FD)
        // The parent's own last close leaves the child's reference, and the relay's mapping.
        expect(a.call("fd_close", write)).toBe(0)
        expect(await written(c, CHILD_FD, "hi")).toEqual({ errno: 0, written: 2 })
        await eventually(() => tryReadA(a, read), "hi")
        expect(tryReadA(a, read)).toBe(-EAGAIN)
        expect(mapped).toHaveLength(1)
        expect(unmapped).toEqual([])
        // The child's close is the last: the end reaches EOF and the kernel unmaps the pipe.
        expect(await closed(c, CHILD_FD)).toEqual({ errno: 0 })
        await eventually(() => tryReadA(a, read), 0)
        await eventually(() => unmapped.length, 1)
      } finally {
        await child.release()
      }
    })
  },
  TEST_CAP_MS,
)

test(
  "an exec successor keeps a relayed pipe end its source imported by slot",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { a, sharedFs } = lanes
      const { read, write, child } = await parentAndChild(lanes)
      try {
        const c = await importingLane(lanes, child.identity, child.slot, CHILD_FD)
        expect(a.call("fd_close", write)).toBe(0)
        const exec = await stageExec(sharedFs, child.identity)
        exec.staging.publish(exec.successor)
        // The source image's close goes with the exec; the successor's reference remains.
        expect(await closed(c, CHILD_FD)).toEqual({ errno: 0 })
        expect(tryReadA(a, read)).toBe(-EAGAIN)
        const d = await importingLane(lanes, exec.identity, exec.slot, SUCCESSOR_FD)
        expect(await written(d, SUCCESSOR_FD, "ex")).toEqual({ errno: 0, written: 2 })
        await eventually(() => tryReadA(a, read), "ex")
        expect(await closed(d, SUCCESSOR_FD)).toEqual({ errno: 0 })
        await eventually(() => tryReadA(a, read), 0)
      } finally {
        await child.release()
      }
    })
  },
  TEST_CAP_MS,
)

test(
  "a rolled-back exec releases the reference its successor took",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { a, sharedFs } = lanes
      const { read, write, child } = await parentAndChild(lanes)
      try {
        const c = await importingLane(lanes, child.identity, child.slot, CHILD_FD)
        expect(a.call("fd_close", write)).toBe(0)
        const exec = await stageExec(sharedFs, child.identity)
        await exec.staging.discard(exec.successor)
        // Only the source's reference is left: its close is the last one.
        expect(tryReadA(a, read)).toBe(-EAGAIN)
        expect(await closed(c, CHILD_FD)).toEqual({ errno: 0 })
        await eventually(() => tryReadA(a, read), 0)
      } finally {
        await child.release()
      }
    })
  },
  TEST_CAP_MS,
)

test(
  "exec staging refuses a malformed endpoint description before any clone",
  async () => {
    await withRelayLanes(async ({ sharedFs, identity }) => {
      const codec = {} as WorkerDescriptorCodec
      const staging = new ExecStaging(sharedFs, new WorkerPipeBroker(), { discard: () => codec })
      const transport = createWorkerProcessTransport({ pid: CHILD_PID, job: 1, cwd: "/" })
      const malformed = { kind: ResourceKind.ENDPOINT, kernelFd: -1 }
      const refusal = await staging
        .stage(transport, { ...transport, data: { filesystem: identity } }, [malformed], () => true)
        .catch((error: unknown) => error)
      expect(refusal).toMatchObject({ errno: ProcessErrno.INVAL })
      expect(transport.data).toBeUndefined()
    })
  },
  TEST_CAP_MS,
)

for (const path of Object.values(ClonePath)) {
  test(
    `a fork child of a child that imported a relayed end writes it and passes it to its exec (${path})`,
    async () => {
      await withRelayLanes(async (lanes) => {
        const { a } = lanes
        const { read, write, child } = await parentAndChild(lanes, path)
        try {
          const c = await importingLane(lanes, child.identity, child.slot, CHILD_FD)
          expect(a.call("fd_close", write)).toBe(0)
          const forkKey = await forked(lanes, child, c)
          // The fork child reaches the end through the relay, by its parent's ring reference.
          expect(await written(c, CHILD_FD, "fk")).toEqual({ errno: 0, written: 2 })
          await eventually(() => tryReadA(a, read), "fk")
          const successor = await execFromFork(lanes, child, forkKey, path)
          expect(await c.run(RelayLaneOp.FORK_EXIT, 0)).toEqual({ errno: 0 })
          const d = await importingLane(lanes, successor.identity, successor.slot, SUCCESSOR_FD)
          expect(await written(d, SUCCESSOR_FD, "ex")).toEqual({ errno: 0, written: 2 })
          await eventually(() => tryReadA(a, read), "ex")
          // The forking image still holds the end: the successor's close is not the last.
          expect(await closed(d, SUCCESSOR_FD)).toEqual({ errno: 0 })
          await blockedWindow()
          expect(tryReadA(a, read)).toBe(-EAGAIN)
          expect(await closed(c, CHILD_FD)).toEqual({ errno: 0 })
          await eventually(() => tryReadA(a, read), 0)
        } finally {
          await child.release()
        }
      })
    },
    TEST_CAP_MS,
  )
}

test(
  "a fork child's exec successor keeps a relayed end after the forking process exits",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { a } = lanes
      const { read, write, controller, child } = await parentAndChild(lanes)
      try {
        const c = await importingLane(lanes, child.identity, child.slot, CHILD_FD)
        expect(a.call("fd_close", write)).toBe(0)
        const forkKey = await forked(lanes, child, c)
        const successor = await execFromFork(lanes, child, forkKey, ClonePath.EXACT)
        const d = await importingLane(lanes, successor.identity, successor.slot, SUCCESSOR_FD)
        // The forking process exits, and the page's reap revokes the pipe ends its pid held.
        await child.kernel.exitProcess(child.identity.contextKey)
        controller.revoke(CHILD_PID)
        expect(await written(d, SUCCESSOR_FD, "or")).toEqual({ errno: 0, written: 2 })
        await eventually(() => tryReadA(a, read), "or")
        await blockedWindow()
        expect(tryReadA(a, read)).toBe(-EAGAIN)
        expect(await closed(d, SUCCESSOR_FD)).toEqual({ errno: 0 })
        await eventually(() => tryReadA(a, read), 0)
      } finally {
        await child.release()
      }
    })
  },
  TEST_CAP_MS,
)

test(
  "a process's exit takes its fork child along, which holds no reference of its own",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { a } = lanes
      const { read, write, controller, child } = await parentAndChild(lanes)
      try {
        const c = await importingLane(lanes, child.identity, child.slot, CHILD_FD)
        expect(a.call("fd_close", write)).toBe(0)
        await forked(lanes, child, c)
        expect(await written(c, CHILD_FD, "or")).toEqual({ errno: 0, written: 2 })
        await eventually(() => tryReadA(a, read), "or")
        // The fork child runs in its parent's realm and exits with it. It borrowed the parent's
        // reference, which goes only with the page's revocation of the parent's pid.
        await child.kernel.exitProcess(child.identity.contextKey)
        await blockedWindow()
        expect(tryReadA(a, read)).toBe(-EAGAIN)
        controller.revoke(CHILD_PID)
        await eventually(() => tryReadA(a, read), 0)
      } finally {
        await child.release()
      }
    })
  },
  TEST_CAP_MS,
)

test(
  "a fork child shares a FIFO end without a ring reference, so its close leaves the FIFO's",
  async () => {
    await withRelayLanes(
      async ({ a, b, sharedFs, identity, mkfifo }) => {
        expect(mkfifo("p")).toBe(SUCCESS)
        // Lane B, another process, opens first: the page makes the FIFO's pipe for it.
        const held = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
          text: "p",
          rights: PIPE_READ_RIGHTS,
          fdflags: FDFLAG_NONBLOCK,
        })
        expect(held.errno).toBe(SUCCESS)
        const writer = openLane(a, "p", { rights: PIPE_WRITE_RIGHTS, fdflags: FDFLAG_NONBLOCK })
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
      },
      { fifos: true, foreignRoot: true },
    )
  },
  TEST_CAP_MS,
)
