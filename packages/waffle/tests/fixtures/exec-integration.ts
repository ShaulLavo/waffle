import { BrowserProcessBroker } from "../../browser/process-broker.js"
import { createRuntimeTerminalCodec } from "../../browser/runtime-terminals.js"
import { DescriptorTable } from "../../core/descriptors.js"
import { createNullDevice } from "../../core/devices.js"
import { encodeBytePath } from "../../vfs/bytes.js"
import { VfsEngine } from "../../vfs/engine.js"
import { FsContextTable } from "../../vfs/kernel/process-table.js"
import { TmpfsBudget, TmpfsDriver } from "../../vfs/tmpfs.js"
import { VfsKernelDispatcher } from "../../vfs/transport/kernel-dispatcher.js"
import { LaneSupervisor } from "../../vfs/transport/supervisor.js"
import { ROOT_CALLER } from "../../vfs/types.js"
import { createTestIdentity, localProcessFilesystem } from "./vfs-test-identity.js"
import { attachOwner, inProcessOwner } from "../owner-page-helpers.js"
import type { SpawnedFilesystem, StagedSuccessor } from "../../browser/process-broker/contracts.js"
import { SpawnHost } from "../../vfs/worker/spawn-host.js"
import { KernelRequestType } from "../../vfs/worker/protocol.js"
import { localSpawnLanes } from "./authority-lane.js"
import {
  createSpawnedVfsIdentity,
  revokeVfsIdentity,
  type VfsIdentity,
} from "../../vfs/runtime-bridge.js"
import {
  SharedMemoryLedger,
  declareSharedMemoryPlatform,
  bytes,
} from "../../memory/reservations.js"
import { ProcessIdentityAllocator } from "../../proc/identity.js"
import { ExecutableRegistry } from "../../proc/registry.js"
import { ProcessTable } from "../../proc/table.js"
import type { ExecRequest, ProcessExit } from "../../proc/types.js"
import {
  WorkerProcessClient,
  createWorkerProcessTransport,
  type WorkerProcessMessage,
} from "../../proc/worker-client.js"
import { createWorkerPipeCodec } from "../../proc/worker-pipes.js"
import { groupLinkProgram } from "./group-link-program.js"
import { execCallerGuest, execTargetGuest, execFailureGuest } from "./exec-guest.js"
import { onAbandonedTest, swapGlobalWorker } from "../helpers/global-worker.js"
import { publishHostSpawn } from "../../proc/owner/host-spawn.js"

export type ExecIntegrationMode =
  | "replace"
  | "start-section-failure"
  | "adapter-setup-failure"
  | "runtime-trap"
  | "twice"
  | "preopen-remap"
  | "omit-preopen"
  | "capacity-exec"
  | "capacity-control"
interface LocalKernel {
  readonly supervisor: LaneSupervisor
  readonly dispatcher: VfsKernelDispatcher
  readonly processTable: FsContextTable
}

/**
 * Owner spawn against the in-thread kernel, as `SharedFilesystem` does against the kernel
 * Worker: the owner's authority lane clones kernel fds through the production `SpawnHost`, and
 * page receipt claims the child's record, which its lane adopts when the child connects.
 * Teardown closes the dispatcher, as the kernel Worker's exit would.
 */
function ownerSpawnKernel(kernel: LocalKernel, localFs: ReturnType<typeof localProcessFilesystem>) {
  const table = kernel.processTable
  const spawnHost = new SpawnHost(kernel)
  const lanes = localSpawnLanes(spawnHost, kernel.supervisor)
  const settleCwd = async (
    type:
      | typeof KernelRequestType.COMMIT_PROCESS_CWD
      | typeof KernelRequestType.ROLLBACK_PROCESS_CWD,
    txId: number,
  ) => {
    await spawnHost.handle({ id: 0, type, txId }, 0)
  }
  return {
    // The root's record, made at adoption as the kernel Worker makes it.
    async initProcessCwd(identity: VfsIdentity, cwd: string) {
      const request = {
        id: 0,
        type: KernelRequestType.INIT_PROCESS_CWD,
        context: identity.contextKey,
        caller: identity.caller,
        cwd,
      } as const
      const txId = (await spawnHost.handle(request, 0)) as number
      return {
        commit: () => settleCwd(KernelRequestType.COMMIT_PROCESS_CWD, txId),
        rollback: () => settleCwd(KernelRequestType.ROLLBACK_PROCESS_CWD, txId),
      }
    },
    openSpawnLane: lanes.openSpawnLane,
    fenceSpawnLane: lanes.fenceSpawnLane,
    releaseSpawnLane: lanes.releaseSpawnLane,
    async attachSpawned(
      template: VfsIdentity,
      child: SpawnedFilesystem,
      park?: { readonly sab: SharedArrayBuffer; release(): void },
    ): Promise<StagedSuccessor> {
      const identity = createSpawnedVfsIdentity(template, child.contextKey, child.parentCaller)
      table.claimSpawned(
        child.contextKey,
        child.cloned ? "adopt" : "create",
        child.parentContextKey,
        child.parentCaller,
        child.task,
        child.image,
      ).pendingPort = undefined
      localFs.stagePark(identity.laneId, park)
      return {
        identity,
        publish: () => table.publishProcess(child.contextKey),
        rollback: async () => {
          revokeVfsIdentity(identity)
          localFs.releasePark(identity.laneId)
          await table.exitProcess(child.contextKey)
        },
      }
    },
    exitSpawned: (context: number) => table.exitProcess(context),
  }
}

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}
type ChildExit = { pid: number; parentPid: number; result: ProcessExit }

function refusedWithENOMEM(exit: ChildExit | undefined): boolean {
  return exit?.result.kind === "start-failed" && exit.result.error === "ENOMEM"
}

/**
 * Child exits in the order the supervisor reports them. A refused child's report is delivered on
 * its own schedule and can trail its parent's exit, so readers wait for the event they need.
 */
function childExitLog() {
  const exits: ChildExit[] = []
  let arrived = Promise.withResolvers<void>()
  return {
    record(event: ChildExit) {
      exits.push(event)
      arrived.resolve()
      arrived = Promise.withResolvers<void>()
    },
    async find(match: (event: ChildExit) => boolean): Promise<ChildExit> {
      for (;;) {
        const found = exits.find(match)
        if (found) return found
        await arrived.promise
      }
    },
  }
}

async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("exec integration deadline")), 15000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** What one exec-integration mode exercises, derived once from its name. */
function execModeShape(mode: ExecIntegrationMode) {
  const capacity = mode.startsWith("capacity")
  const preservePreopen = mode !== "omit-preopen"
  return {
    capacity,
    control: mode === "capacity-control",
    expectedFailure:
      mode === "start-section-failure" ||
      mode === "adapter-setup-failure" ||
      mode === "runtime-trap",
    preservePreopen,
    openFile: !capacity && preservePreopen && mode !== "preopen-remap",
    images: mode === "twice" ? 3 : 2,
  }
}

export async function runExecIntegration(options: {
  workerUrl: string
  mode: ExecIntegrationMode
}) {
  const { capacity, control, expectedFailure, preservePreopen, openFile, images } = execModeShape(
    options.mode,
  )
  const platform = declareSharedMemoryPlatform(
    capacity
      ? {
          kind: "bounded",
          // Exec's replacement image peaks near 203 MB; a second concurrent image, which the
          // control spawns, would need near 337 MB.
          budgetBytes: bytes(256 * 1024 ** 2),
          counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
        }
      : { kind: "unbounded" },
  )
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
  const NativeWorker = globalThis.Worker
  const workers: Worker[] = []
  const stopped = new Set<Worker>()
  const events: string[] = []
  const ports: MessagePort[] = []
  const errors: unknown[] = []
  const exits = childExitLog()
  const notices: WorkerProcessMessage[] = []
  let launching = ""
  const labels = new WeakMap<Worker, string>()
  const restoreWorker = swapGlobalWorker(
    class extends NativeWorker {
      constructor(url: string | URL, configuration?: WorkerOptions) {
        super(url, configuration)
        workers.push(this)
        labels.set(this, launching)
        events.push(`worker:${launching}`)
      }
      // oxlint-disable-next-line typescript/no-misused-promises -- Worker.terminate fakes model Node's promise-returning terminate, which the runtime awaits when present.
      override terminate() {
        const complete = () => {
          stopped.add(this)
          events.push(`stopped:${labels.get(this)}`)
        }
        const pending: unknown = Reflect.apply(NativeWorker.prototype.terminate, this, [])
        if (pending && typeof pending === "object" && "then" in pending)
          return Promise.resolve(pending).then(complete)
        complete()
      }
    },
  )
  const stopLiveWorkers = () =>
    Promise.all(
      workers.filter((worker) => !stopped.has(worker)).map((worker) => worker.terminate()),
    )
  const disarm = onAbandonedTest(async () => {
    restoreWorker()
    await stopLiveWorkers()
    for (const port of ports) port.close()
    reservations.dispose()
  })
  const identities = new ProcessIdentityAllocator()
  const table = new ProcessTable(identities)
  const registry = new ExecutableRegistry()
  const budget = new TmpfsBudget(32 * 1024 * 1024)
  const engine = new VfsEngine({ tmpfsBudget: budget })
  await engine.mount({
    at: "/",
    driver: new TmpfsDriver({ volumeId: "exec-integration", budget, rootMode: 0o755 }),
    type: "tmpfs",
  })
  const rootDirectory = await engine.openRoot("/", {}, ROOT_CALLER)
  try {
    await rootDirectory.mkdir("next", { mode: 0o755 })
  } finally {
    await rootDirectory.close()
  }
  const seedFile = await engine.openPath(
    encodeBytePath("/exec-file"),
    { access: "write", create: true, truncate: true, mode: 0o644 },
    ROOT_CALLER,
  )
  try {
    await seedFile.write(new TextEncoder().encode("kept"))
  } finally {
    await seedFile.close()
  }
  const laneSupervisor = new LaneSupervisor()
  // Every reading differs, so a context that took the clock never shares its start by chance.
  let readings = 0
  /** Each context made from another: both tasks and start times, in order. */
  const inherited: {
    readonly source: { readonly taskPid: number; readonly started: number }
    readonly child: { readonly taskPid: number; readonly started: number }
  }[] = []
  const kernelProcessTable: FsContextTable = new FsContextTable(engine, {
    clock: { sinceBoot: () => ++readings, bootEpochMs: 0 },
    onContextInherited(source, child) {
      const of = (context: number) => {
        const proc = kernelProcessTable.getProcess(context)
        return { taskPid: proc?.taskPid ?? 0, started: proc?.started ?? 0 }
      }
      inherited.push({ source: of(source), child: of(child) })
    },
  })
  const dispatcher = new VfsKernelDispatcher(engine, laneSupervisor, {
    processTable: kernelProcessTable,
    useWaitAsyncDoorbell: true,
  })
  const kernel = { supervisor: laneSupervisor, dispatcher, processTable: kernelProcessTable }

  const group = capacity ? await groupLinkProgram() : undefined
  let pid = 0
  let targetAdmissionGuestBytes: number | undefined
  const request: ExecRequest = {
    executable: options.mode === "twice" ? "middle" : "target",
    argv: ["next", "a b"],
    env:
      options.mode === "adapter-setup-failure"
        ? { NEW: "value", INJECT: "adapter" }
        : { NEW: "value" },
    cwd: "/next",
    fds: (preservePreopen
      ? [
          { parent: 1, child: 1 },
          { parent: options.mode === "preopen-remap" ? 4 : 3, child: 3 },
        ]
      : [{ parent: 1, child: 1 }]
    ).concat(
      openFile
        ? [
            { parent: 0, child: 7 },
            { parent: 4, child: 11 },
          ]
        : [],
    ),
  }
  registry.register("caller", {
    adapter: "fixture",
    module: () => execCallerGuest(request, control, capacity ? 1024 : 64, openFile),
  })
  registry.register("middle", {
    adapter: "fixture",
    module: () =>
      execCallerGuest({
        ...request,
        executable: "target",
        fds: request.fds.map((binding) => ({ parent: binding.child, child: binding.child })),
      }),
  })
  registry.register("target", {
    adapter: "fixture",
    module: () =>
      group?.module ??
      (options.mode === "start-section-failure" || options.mode === "runtime-trap"
        ? execFailureGuest(options.mode === "start-section-failure")
        : execTargetGuest(pid, request, preservePreopen)),
  })
  let output = ""
  const broker = new BrowserProcessBroker({
    reservations,
    identities,
    table,
    registry,
    memoryGroups: { maximumPages: 1024, stackBytes: 65536 },
    onError: (error) => errors.push(error),
    // The production owner on this thread: it stays out of the guest Worker counts, and the
    // installed Node Worker host runs guests only.
    processOwnerWorker: inProcessOwner().source,
    // Page receipt claims each child's kernel record; its lane adopts it on first connect.
    filesystem: (() => {
      const localFs = localProcessFilesystem(kernel, ports)
      return Object.assign(localFs, ownerSpawnKernel(kernel, localFs))
    })(),
    launch(context) {
      launching = `${context.pid}:${context.generation}`
      events.push(`admitting:${launching}`)
      if (context.request.executable === "target")
        targetAdmissionGuestBytes = reservations
          .snapshot()
          .holders.filter((holder) => holder.label === "guest-memory")
          .reduce((sum, holder) => sum + holder.declaredBytes, 0)
      const selectedGroup = context.request.executable === "target" ? group : undefined
      return broker.launchWorker(context, {
        worker: options.workerUrl,
        memoryGroup: selectedGroup ? "new" : undefined,
        request: {
          module: context.module,
          args: context.request.argv,
          env: context.request.env,
          ...(selectedGroup ? { linkPlan: selectedGroup.linkPlan } : {}),
        },
      })
    },
  })
  const descriptors = new DescriptorTable()
  const terminal = {
    kind: "terminal" as const,
    read: () => 0,
    write: () => 0,
    readiness: () => ({ readable: true, writable: true, hangup: false }),
  }
  descriptors.openAt(1, terminal, (1n << 29n) - 1n, 0n)
  descriptors.openAt(2, { ...terminal }, (1n << 29n) - 1n, 0n)
  descriptors.openAt(9, createNullDevice(), 0n, 0n)
  const rootFilesystem = createTestIdentity()
  const root = createWorkerProcessTransport({ identity: identities.buffer, capacity: 16 })
  root.data = { filesystem: rootFilesystem }
  const parent = new WorkerProcessClient({
    transport: root,
    descriptors,
    codec: createRuntimeTerminalCodec({ descriptors, fallback: createWorkerPipeCodec() }),
    postMessage: (message) => notices.push(message),
  })
  try {
    await broker.adoptRuntimeRoot(root, {
      memory: [],
      output: (_fd, data) => {
        output += new TextDecoder().decode(data)
      },
    })
    const supervisor = await broker.ready()
    supervisor.onChildExit((event) => exits.record(event))
    attachOwner(broker, parent)
    pid = await publishHostSpawn(parent, root.pid, {
      executable: "caller",
      argv: ["caller"],
      env: {},
      cwd: "/",
      job: -1,
      fds: [
        { parent: 1, child: 1 },
        { parent: 2, child: 2 },
        { parent: 9, child: options.mode === "preopen-remap" ? 3 : 9 },
      ],
    })
    for (const message of notices.splice(0)) await broker.runtimeMessage(message, root.pid)
    await broker.admitted(pid)
    await supervisor.start(pid)
    const record = table.require(pid)
    const result = await bounded(supervisor.waitForExit(root.pid, pid))
    await bounded(record.stopping!.complete)
    assert(
      result.kind === "exited" && result.code === (expectedFailure ? 126 : 0),
      `caller failed: ${JSON.stringify(result)}; ${errors.map(String).join("; ")}; ${output}`,
    )
    const failed = control
      ? await bounded(
          exits.find((event) => event.parentPid === pid && event.result.kind === "start-failed"),
        )
      : undefined
    if (control) {
      assert(
        refusedWithENOMEM(failed),
        `spawn-and-wait control did not receive ENOMEM: ${JSON.stringify(failed)}; caller ${JSON.stringify(result)}; workers ${workers.length}; events ${JSON.stringify(events)}; errors ${errors.map(String).join("; ")}`,
      )
      assert(workers.length === 1, "refused spawn constructed a target Worker")
    } else {
      assert(
        record.image.generation === images && workers.length === images,
        "replacement did not keep one PID across images",
      )
      assert(targetAdmissionGuestBytes === 0, "old memory remained charged at target admission")
      for (let generation = 1; generation < images; generation++)
        assert(
          events.indexOf(`stopped:${pid}:${generation}`) <
            events.indexOf(`admitting:${pid}:${generation + 1}`),
          "target admission preceded old physical stop",
        )
      if (!capacity && !expectedFailure)
        assert(output === "exec-ok\n", `successor terminal output missing: ${output}`)
      if (expectedFailure) {
        assert(
          errors.length === 1,
          "post-commit failure did not report exactly one host diagnostic",
        )
        assert(
          String(errors[0])
            .toLowerCase()
            .includes(
              options.mode === "adapter-setup-failure" ? "adapter setup refused" : "unreachable",
            ),
          `lost replacement diagnostic: ${errors.map(String).join("; ")}`,
        )
        assert(output === "", "replacement failure wrote to a guest descriptor")
      } else assert(errors.length === 0, errors.map(String).join("; "))
    }
    assert(stopped.size === workers.length, "an image Worker remained alive")
    return {
      mode: options.mode,
      pid,
      result,
      images: workers.length,
      output,
      targetAdmissionGuestBytes,
      hostDiagnostics: expectedFailure ? errors.map(String) : undefined,
      controlFailure: failed?.result,
      events,
      budgetBytes: reservations.snapshot().budgetBytes,
      // The start times of the contexts the exec'd process ran in, oldest first.
      // Each exec successor of the process, against the context it replaced.
      execs: inherited.filter((step) => step.child.taskPid === pid && step.source.taskPid === pid),
    }
  } finally {
    try {
      await broker.dispose()
    } finally {
      await stopLiveWorkers()
      descriptors.dispose()
      await dispatcher.close()
      for (const port of ports) port.close()
      reservations.dispose()
      restoreWorker()
      disarm()
    }
  }
}
