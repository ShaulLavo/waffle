import { expect } from "bun:test"
import { ExecStaging } from "../../browser/process-broker/exec-staging.js"
import type { SharedFilesystem } from "../../browser/shared-fs.js"
import { LaneKernel } from "../../proc/owner/kernel-lane.js"
import type { StageContextResult } from "../../vfs/kernel/process-table.js"
import { ResourceKind } from "../../proc/owner/resource-kind.js"
import {
  createWorkerProcessTransport,
  type WorkerDescriptorCodec,
} from "../../proc/worker-client.js"
import { WorkerPipeBroker } from "../../proc/worker-pipes.js"
import type { VfsIdentity } from "../../vfs/runtime-bridge.js"
import { PIPE_WRITE_RIGHTS, RelayLaneOp } from "./relay-lane-ops.js"
import type { RelayLanes, RemoteLane, WriteResult } from "./relay-lanes.js"

// How an endpoint a lane reaches through the kernel's relay crosses into another process: a
// spawned child staged on the page's spawn lane, its exec successor staged through the page's exec
// staging, and a fork of the child, each with a Worker lane that imports the end by its slot.

export const CHILD_PID = 7001
/** The pid a fork of the spawned child runs as. */
export const FORK_PID = 7002
/** The guest fd the child binds the inherited end at. */
export const CHILD_FD = 1
/** The guest fd the exec successor binds it at: its clone lands there, not at the source's fd. */
export const SUCCESSOR_FD = 4

/**
 * How a slot reaches a new table: `EXACT` names the slots it keeps (`STAGE_CONTEXT` with
 * `sourceFds`, `cloneSelectedExact`), `LEGACY` clones by `SPAWN_FDS` for a spawn and the whole
 * table for an exec (`cloneForFork`), naming the slots its bindings keep (`endpointFds`), as the
 * process owner does.
 */
export const ClonePath = { EXACT: "exact", LEGACY: "legacy" } as const
export type ClonePath = (typeof ClonePath)[keyof typeof ClonePath]

export interface Spawned {
  readonly identity: VfsIdentity
  /** The child's kernel slot for the parent's end. */
  readonly slot: number
  /** The page's authority lane the child was staged on, which forks it. */
  readonly kernel: LaneKernel
  release(): Promise<void>
}

/** The one endpoint entry a staged table reports: the slot its lanes reach through the relay. */
function endpointSlot(staged: StageContextResult): number {
  const endpoints = staged.vfsEntries.filter((entry) => entry.resource === ResourceKind.ENDPOINT)
  expect(endpoints).toHaveLength(1)
  return endpoints[0]!.fd
}

/** Stage a child of `parent` that keeps the kernel slot `slot`, by `path`, and attach its lane. */
export async function spawnKeeping(
  sharedFs: SharedFilesystem,
  parent: VfsIdentity,
  slot: number,
  path: ClonePath = ClonePath.EXACT,
): Promise<Spawned> {
  const spawnLane = sharedFs.openSpawnLane(() => {})
  const kernel = new LaneKernel(spawnLane.sab, spawnLane.ownerEpoch)
  const childContext = sharedFs.createIdentity().contextKey
  const task = { taskPid: CHILD_PID }
  // The clone reports as an endpoint: the child holds a ring reference of its own to a pipe end,
  // and shares a FIFO end's description.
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

/**
 * A lane of `identity` in a Worker, which binds the endpoint slot `slot` at guest fd `fd` with
 * `rights`.
 */
export async function importingLane(
  lanes: RelayLanes,
  identity: VfsIdentity,
  slot: number,
  fd: number,
  rights: bigint = PIPE_WRITE_RIGHTS,
): Promise<RemoteLane> {
  const lane = await lanes.startLane(lanes.sharedFs.connect(identity))
  expect(
    await lane.run<{ errno: number }>(RelayLaneOp.IMPORT_ENDPOINT, slot, { target: fd, rights }),
  ).toEqual({ errno: 0 })
  return lane
}

export function written(lane: RemoteLane, fd: number, text: string): Promise<WriteResult> {
  return lane.run<WriteResult>(RelayLaneOp.WRITE, fd, { text })
}

export function closed(lane: RemoteLane, fd: number): Promise<{ errno: number }> {
  return lane.run<{ errno: number }>(RelayLaneOp.CLOSE, fd)
}

/**
 * Stage, through the page's exec staging, the exec of `source` keeping the endpoint at
 * `CHILD_FD` with `rightsBase`, as its lane's codec described it: the successor's identity and its
 * endpoint token.
 */
export async function stageExec(
  sharedFs: SharedFilesystem,
  source: VfsIdentity,
  rightsBase: bigint = PIPE_WRITE_RIGHTS,
) {
  const codec = {} as WorkerDescriptorCodec
  const staging = new ExecStaging(sharedFs, new WorkerPipeBroker(), { discard: () => codec })
  const transport = createWorkerProcessTransport({ pid: CHILD_PID, job: 1, cwd: "/" })
  const successor = {
    ...transport,
    bindings: [{ fd: SUCCESSOR_FD, reference: 0, rightsBase, rightsInheriting: 0n }],
  }
  const described = { kind: ResourceKind.ENDPOINT, kernelFd: CHILD_FD }
  const staged = await staging.reserve(
    successor,
    { ...transport, data: { filesystem: source } },
    [described],
    () => true,
  )
  await staged.populate()
  // The token now names the successor's own clone of the slot.
  const token = successor.resources[0] as { readonly kind: string; readonly kernelFd: number }
  expect(token.kind).toBe(ResourceKind.ENDPOINT)
  const identity = (successor.data as { readonly filesystem: VfsIdentity }).filesystem
  return { staging, successor, identity, slot: token.kernelFd }
}

/** Fork `child`'s lane `c` into a fork child running as `FORK_PID`: its context key. */
export async function forked(lanes: RelayLanes, child: Spawned, c: RemoteLane): Promise<bigint> {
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
export async function execFromFork(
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
