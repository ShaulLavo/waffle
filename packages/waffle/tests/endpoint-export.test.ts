import { expect, test } from "bun:test"
import { ExecStaging } from "../browser/process-broker/exec-staging.js"
import type { SharedFilesystem } from "../browser/shared-fs.js"
import { EAGAIN } from "../core/control/errno.js"
import { ProcessErrno } from "../core/control/errors.js"
import { descriptorKernelFd } from "../core/descriptors.js"
import { LaneKernel } from "../proc/owner/kernel-lane.js"
import { ResourceKind } from "../proc/owner/resource-kind.js"
import { createWorkerProcessTransport, type WorkerDescriptorCodec } from "../proc/worker-client.js"
import { WorkerPipeBroker } from "../proc/worker-pipes.js"
import type { VfsIdentity } from "../vfs/runtime-bridge.js"
import { PIPE_WRITE_RIGHTS, RelayLaneOp } from "./fixtures/relay-lane-ops.js"
import {
  eventually,
  TEST_CAP_MS,
  tryReadA,
  withRelayLanes,
  type RelayLanes,
  type RemoteLane,
  type WriteResult,
} from "./fixtures/relay-lanes.js"

// A pipe end a lane reaches only through the kernel's relay travels into a spawned child or an
// exec successor as its kernel slot. The kernel gives the new table a ring reference of its own,
// so the end stays open until every process that holds it has closed it.

const CHILD_PID = 7001
/** The guest fd the child binds the inherited write end at. */
const CHILD_FD = 1
/** The guest fd the exec successor binds it at: its clone lands there, not at the source's fd. */
const SUCCESSOR_FD = 4

interface Spawned {
  readonly identity: VfsIdentity
  /** The child's kernel slot for the parent's write end. */
  readonly slot: number
  release(): Promise<void>
}

/** Stage a child of `parent` that keeps the kernel slot `slot`, and attach its lane. */
async function spawnKeeping(
  sharedFs: SharedFilesystem,
  parent: VfsIdentity,
  slot: number,
): Promise<Spawned> {
  const spawnLane = sharedFs.openSpawnLane(() => {})
  const kernel = new LaneKernel(spawnLane.sab, spawnLane.ownerEpoch)
  const childContext = sharedFs.createIdentity().contextKey
  const task = { taskPid: CHILD_PID }
  const staged = await kernel.stageContext({
    parentContext: parent.contextKey,
    childContext,
    task,
    sourceFds: [slot],
  })
  // The clone reports as an endpoint: the child holds the ring of its own reference.
  const endpoints = staged.vfsEntries.filter((entry) => entry.resource === ResourceKind.ENDPOINT)
  expect(endpoints).toHaveLength(1)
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
    slot: endpoints[0]!.fd,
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
async function parentAndChild(lanes: RelayLanes) {
  const { read, write } = lanes.pipe()
  const slot = descriptorKernelFd(lanes.a.wasi.descriptors.get(write)!)!
  const child = await spawnKeeping(lanes.sharedFs, lanes.identity, slot)
  return { read, write, child }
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
