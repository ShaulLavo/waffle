import { expect } from "bun:test"
import { OpenAccess } from "../../core/open-access.js"
import { ESRCH } from "../../core/control/errno.js"
import { RIGHTS_ALL } from "../../core/rights.js"
import type { PipeDirection } from "../../core/slot-kind.js"
import { releaseDirectoryStampUnit } from "../../proc/directory.js"
import type { KernelLaneStep } from "../../proc/owner/kernel-lane.js"
import { serveSpawn, type OwnerLaunchPayload, type OwnerSpawnStep } from "../../proc/owner/spawn.js"
import type { WorkerProcessTransport } from "../../proc/worker-client.js"
import type { StageFileAction } from "../../vfs/kernel/process-table.js"
import { WORD_OPCODE, IdentityCounter } from "../../vfs/transport/lane-layout.js"
import { createKernelEnv } from "../helpers/authority-kernel-env.js"
import { FifoPage } from "./fifo-page.js"
import { makeS2a2OwnerEnv, readAdmission } from "./s2a2-harness.js"

export function open(path: string, access: "read" | "write" | "readwrite", targetFd = 0) {
  return {
    kind: "open",
    targetFd,
    path,
    options: { access },
    cloexec: false,
    nonBlock: false,
  } as const
}

interface Barriers {
  lane?(step: KernelLaneStep, opcode: number): void | Promise<void>
  owner?(step: OwnerSpawnStep): void | Promise<void>
}

export async function stagedFifo(
  cleanup: (() => Promise<void>)[],
  barriers: Barriers = {},
  transport?: WorkerProcessTransport,
) {
  const page = new FifoPage()
  const env = await createKernelEnv({ fifoPipes: page })
  cleanup.push(async () => {
    try {
      await env.dispose()
    } finally {
      page.dispose()
    }
  })
  const { image, root } = makeS2a2OwnerEnv({ transport })
  const parent = env.attachGuest(image.caller)
  const calls: number[] = []
  const { kernel, sab, laneId } = await env.attachAuthority((step) => {
    const opcode = Atomics.load(new Int32Array(sab), WORD_OPCODE)
    if (step === "publishing") calls.push(opcode)
    return barriers.lane?.(step, opcode)
  })
  const child = Atomics.load(new Int32Array(image.root.vfsAllocator), IdentityCounter.NEXT_CONTEXT)
  const launches: OwnerLaunchPayload[] = []
  const errors: unknown[] = []
  const host = {
    kernel,
    barrier: barriers.owner,
    launch: (payload: OwnerLaunchPayload) => launches.push(payload),
    report: (error: unknown) => errors.push(error),
  }
  const fifo = (path: string) =>
    env.engine.createFifoNode(new TextEncoder().encode(path), image.caller, undefined, false, 0o666)
  await fifo("/p")
  let id = 0
  const spawn = (
    stageActions: readonly StageFileAction[],
    exact?: { kernelFd: number; inherit: bigint },
  ) =>
    serveSpawn(
      image,
      {
        executable: "child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: 0,
        fds: [],
        bindings: [],
        resources: [],
        launchData: false,
        stageActions,
        ...(exact
          ? {
              exactDescriptors: true,
              bindings: [
                {
                  fd: 3,
                  reference: 0,
                  rightsBase: RIGHTS_ALL,
                  rightsInheriting: exact.inherit,
                  preopen: "/",
                },
              ],
              resources: [{ kind: "vfs", resource: "directory", kernelFd: exact.kernelFd }],
            }
          : {}),
      },
      host,
      { id: ++id },
    )
  const parked = () => {
    const gate = Promise.withResolvers<PipeDirection>()
    page.onAbsent = gate.resolve
    return gate.promise
  }
  const close = async () => {
    for (const launch of launches) {
      if (launch.kind !== "spawn") throw new Error("Expected a spawned child")
      await kernel.exitProcess(launch.contextKey)
      releaseDirectoryStampUnit(launch.stamp)
    }
    expect(readAdmission(root.directory).active).toBe(0n)
    expect((await env.processTable.fifos()).size).toBe(0)
    expect(page.pipes.size).toBe(0)
    expect(page.faults).toEqual([])
    expect(errors).toEqual([])
  }
  return {
    env,
    root,
    image,
    parent,
    kernel,
    laneId,
    calls,
    child,
    launches,
    errors,
    fifo,
    spawn,
    parked,
    close,
    page,
  }
}

/** Exercise a real unpublished stage in the broker's directory without launching a child. */
export async function withFifoAdmission(
  root: WorkerProcessTransport,
  check: (release: () => Promise<void>) => Promise<void>,
): Promise<void> {
  const cleanup: (() => Promise<void>)[] = []
  try {
    const f = await stagedFifo(cleanup, {}, root)
    const parked = f.parked()
    const stage = f.spawn([open("/p", OpenAccess.READ)])
    await parked
    // Join an independent turn so the owner has the pending acknowledgement.
    await f.kernel.exitProcess(f.child + 1)
    const release = async () => {
      f.image.spawnCancel!.abort()
      expect(await stage).toBe(-ESRCH)
    }
    try {
      await check(release)
    } finally {
      await release()
    }
    await f.close()
  } finally {
    for (const dispose of cleanup) await dispose()
  }
}
