import { expect, test } from "bun:test"
import { ExecStaging } from "../browser/process-broker/exec-staging.js"
import { EAGAIN } from "../core/control/errno.js"
import { ProcessErrno } from "../core/control/errors.js"
import { descriptorKernelFd } from "../core/descriptors.js"
import { ResourceKind } from "../proc/owner/resource-kind.js"
import { createWorkerProcessTransport, type WorkerDescriptorCodec } from "../proc/worker-client.js"
import { WorkerPipeBroker } from "../proc/worker-pipes.js"
import {
  CHILD_FD,
  CHILD_PID,
  ClonePath,
  closed,
  execFromFork,
  forked,
  importingLane,
  spawnKeeping,
  stageExec,
  SUCCESSOR_FD,
  written,
} from "./fixtures/endpoint-export-harness.js"
import { createKernelLane } from "./fixtures/kernel-lane.js"
import { RelayLaneOp, relayLanePreview1 } from "./fixtures/relay-lane-ops.js"
import {
  blockedWindow,
  eventually,
  TEST_CAP_MS,
  tryReadA,
  withRelayLanes,
  type RelayLanes,
} from "./fixtures/relay-lanes.js"

// A pipe end a lane reaches only through the kernel's relay travels into a spawned child or an
// exec successor as its kernel slot, and into a fork child with the rest of the table. The kernel
// gives a spawned child or exec successor a ring reference of its own, so the end stays open until
// every process that holds it has closed it. A fork child exits with its parent, so it uses the
// parent's. A FIFO end keeps its reservation on the description instead
// (`fifo-ends-across-processes.test.ts`).

/** Lane A's pipe, its write end's slot, and a staged child that keeps that slot. */
async function parentAndChild(lanes: RelayLanes, path: ClonePath = ClonePath.EXACT) {
  const { read, write, controller } = lanes.pipe()
  const slot = descriptorKernelFd(lanes.a.wasi.descriptors.get(write)!)!
  const child = await spawnKeeping(lanes.sharedFs, lanes.identity, slot, path)
  return { read, write, controller, child }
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
        await exec.staging.publish(exec.successor)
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
        .reserve(
          transport,
          { ...transport, data: { filesystem: identity } },
          [malformed],
          () => true,
        )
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
  "the exec snapshot returns a reserved ring when a sibling closes its last slot",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { a, sharedFs } = lanes
      const { read, write, child } = await parentAndChild(lanes)
      const closeChild = await importingLane(lanes, child.identity, child.slot, CHILD_FD)
      const successor = await sharedFs.reserveSuccessor(child.identity, { fds: [], streams: [] })
      try {
        expect(a.call("fd_close", write)).toBe(0)
        expect(await closed(closeChild, CHILD_FD)).toEqual({ errno: 0 })
        // Admission holds the last reference until the snapshot observes the close.
        expect(tryReadA(a, read)).toBe(-EAGAIN)
        const snapshot = await successor.populate()
        expect(snapshot?.slots).toEqual([])
        await eventually(() => tryReadA(a, read), 0)
      } finally {
        await successor.rollback()
        await child.release()
      }
    })
  },
  TEST_CAP_MS,
)

test(
  "exact exec inherits a pipe opened after reservation without an EOF gap",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { sharedFs } = lanes
      const { child } = await parentAndChild(lanes)
      const a = createKernelLane(
        { client: sharedFs.connect(child.identity), dispose() {} },
        relayLanePreview1(),
        { sibling: true },
      )
      const pending = await sharedFs.reserveSuccessor(child.identity, { fds: [], streams: [] })
      try {
        const { read, write } = lanes.pipe(undefined, a)
        const snapshot = await pending.populate()
        expect(snapshot?.slots.find(({ fd }) => fd === write)?.resource).toBe(ResourceKind.ENDPOINT)
        await pending.publish()
        expect(a.call("fd_close", write)).toBe(0)
        expect(tryReadA(a, read)).toBe(-EAGAIN)
        const next = await importingLane(lanes, pending.identity, write, write)
        expect(await written(next, write, "after")).toEqual({ errno: 0, written: 5 })
        await eventually(() => tryReadA(a, read), "after")
        expect(await closed(next, write)).toEqual({ errno: 0 })
        await eventually(() => tryReadA(a, read), 0)
      } finally {
        a.dispose()
        await sharedFs.reapProcess(pending.identity)
        await child.release()
      }
    })
  },
  TEST_CAP_MS,
)
