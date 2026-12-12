import assert from "node:assert/strict"
import { createRuntime, type RuntimeProcessContext } from "../../runtime.js"
import { DescriptorTable } from "../../core/descriptors.js"
import { captureProcessObserver } from "../../proc/observation.js"
import { readOutcome } from "../../proc/outcome.js"
import type { LinkedWorkerRequest } from "../../link/index.js"
import {
  ownerAttachmentPort,
  workerProcessPipeRegistry,
  workerProcessState,
} from "../../proc/worker-client.js"
import { WorkerPipeHost } from "../../proc/worker-pipes.js"
import { attachPipePublicationRegistry, type PipeEndpoint } from "../../proc/pipes.js"
import { groupLinkProgram } from "./group-link-program.js"
import { BrowserProcessBroker } from "../../browser/process-broker.js"
import { FilesystemSection } from "../../core/filesystem-section.js"
import { adoptPipeRuntimeRoot } from "../threads-runtime-host.js"
import { onAbandonedTest, realGlobalWorker, swapGlobalWorker } from "../helpers/global-worker.js"
import type { VfsIdentity as FilesystemIdentity } from "../../vfs/runtime-bridge.js"
import { publishHostSpawn } from "../../proc/owner/host-spawn.js"

export type SharedExecMode =
  | "replace"
  | "unclassified"
  | "missing"
  | "shebang"
  | "registration"
  | "filesystem-fence"
  | "controller-fence"
  | "controller-stop"
  | "source-acquisition"
  | "target-acquisition"
  | "descriptors"
  | "native-failure"
  | "filesystem-failure"
  | "controller-failure"
  | "cleanup-failure"
  | "adapter-handle"
  | "late-adapter-handle"
  | "adapter-before-worker"
  | "adapter-handle-failure"
  | "adapter-before-worker-failure"
  | "adapter-handle-kill"
  | "adapter-kill-before-stop"
  | "adapter-handle-dispose"
  | "late-adapter-dispose"

function sourceTarget(mode: SharedExecMode): string {
  if (mode === "missing") return "/missing"
  if (mode === "shebang") return "/script"
  return "/held-host"
}

function sourceEnvironment(mode: SharedExecMode): Record<string, string> {
  return {
    TARGET: sourceTarget(mode),
    EXPECT: mode === "missing" ? "-44" : "-58",
    DESCRIPTORS: mode === "descriptors" ? "1" : "0",
  }
}

/** Public Runtime, genuine filesystem Worker, imported PIE and gated real native return. */
export async function sharedCallerExec(mode: SharedExecMode) {
  const nativeTerminate = realGlobalWorker.prototype.terminate
  const workers: Worker[] = []
  const allWorkers: Worker[] = []
  const stopped = new Set<Worker>()
  const stopEntered = Promise.withResolvers<void>()
  const stopGate = Promise.withResolvers<void>()
  const sourceReady = Promise.withResolvers<void>()
  const rejected = Promise.withResolvers<unknown>()
  const targetEntered = Promise.withResolvers<void>()
  const targetGate = Promise.withResolvers<void>()
  const fenceEntered = Promise.withResolvers<void>()
  const controllerStopEntered = Promise.withResolvers<void>()
  const controllerStopGate = Promise.withResolvers<void>()
  const handleGate = Promise.withResolvers<void>()
  const snapshot = Promise.withResolvers<void>()
  const adapterEntered = Promise.withResolvers<void>()
  const adapterGate = Promise.withResolvers<void>()
  let adapterHandleStops = 0
  let adapterCleanupComplete = false
  let processOwner: BrowserProcessBroker | undefined
  let beforeStop: (() => void) | undefined
  let sourceFilesystem: FilesystemIdentity | undefined
  let heldSection: FilesystemSection | undefined
  let sectionActive = false
  let sourceWorker: Worker | undefined
  let source: RuntimeProcessContext | undefined
  let target: RuntimeProcessContext | undefined
  let targetEntries = 0
  let replacedRegistrationEntries = 0
  let runtime: ReturnType<typeof createRuntime> | undefined
  let descriptorPipe: PipeEndpoint | undefined
  const descriptors = new DescriptorTable()
  const negative = mode === "unclassified" || mode === "missing" || mode === "shebang"
  const debt = mode.endsWith("-failure")
  const gatedAdapter = (mode.startsWith("adapter-") || mode.startsWith("late-adapter-")) && !debt
  const lateSource = mode === "source-acquisition" || mode.startsWith("late-adapter-")
  const cleanup = {
    createdWorkers: 0,
    nativeReturns: 0,
    runtimeDisposed: false,
    debtOwnerRetained: debt,
  }
  const failure = new Error(`injected ${mode}`)
  let faulted = false
  const failStop = () => {
    faulted = true
    throw failure
  }
  let retiring = false
  const restoreWorker = swapGlobalWorker(
    class extends realGlobalWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options)
        allWorkers.push(this)
        // The process owner is runtime infrastructure, not a guest image; it stays out of the counts.
        if (options?.name === "waffle-process-owner") return
        workers.push(this)
        if (String(url).endsWith("shared-caller-exec-worker.ts")) sourceWorker = workers.at(-1)
        this.addEventListener("message", ({ data }) => {
          if (data?.type !== "error") return
          rejected.reject(new Error(data.message))
          sourceReady.reject(new Error(data.message))
        })
      }
      // oxlint-disable-next-line typescript/no-misused-promises -- Worker.terminate fakes model Node's promise-returning terminate, which the runtime awaits when present.
      override async terminate() {
        if (!workers.includes(this)) return Reflect.apply(nativeTerminate, this, [])
        if (this === sourceWorker && !retiring && !negative) {
          stopEntered.resolve()
          await stopGate.promise
          if (mode === "native-failure") failStop()
        }
        await Reflect.apply(nativeTerminate, this, [])
        stopped.add(this)
      }
    },
  )
  const onMessage = (message: unknown) => {
    if (!message || typeof message !== "object" || !("type" in message)) return
    if (message.type === "control-ready") sourceReady.resolve()
    if (message.type === "control-rejected") rejected.resolve(message)
  }
  const start = performance.now()
  const run = async () => {
    const plan = await groupLinkProgram()
    assert(WebAssembly.Module.imports(plan.module).some((entry) => entry.kind === "memory"))
    assert(!WebAssembly.Module.exports(plan.module).some((entry) => entry.kind === "memory"))
    runtime = createRuntime({
      workers: { fs: new URL("../../browser/fs-worker.ts", import.meta.url) },
      filesystem: { storage: "memory" },
      memoryGroups: { maximumPages: 65536, stackBytes: 65536 },
      processHost: (options) =>
        (processOwner = new BrowserProcessBroker({
          ...options,
          onError: () => {},
          filesystem: {
            ...options.filesystem,
            async reserveSuccessor(...args) {
              const reserved = await options.filesystem.reserveSuccessor!(...args)
              return {
                ...reserved,
                populate() {
                  snapshot.resolve()
                  beforeStop?.()
                  return reserved.populate()
                },
              }
            },
            revokeLane: async (identity) => {
              if (mode === "filesystem-fence" && identity.sections === sourceFilesystem?.sections) {
                fenceEntered.resolve()
              }
              await options.filesystem.revokeLane!(identity)
              if (mode === "filesystem-failure" && identity.sections === sourceFilesystem?.sections)
                failStop()
            },
          },
        })),
    })
    runtime.registerAdapter("source", (context, service) => {
      source = context
      if (
        mode === "controller-fence" ||
        mode === "controller-stop" ||
        mode === "controller-failure"
      ) {
        const filesystem = runtime!.filesystem.createIdentity()
        heldSection = new FilesystemSection(filesystem)
        if (mode === "controller-fence") {
          heldSection.enter()
          sectionActive = true
        }
        service.registerController(context.pid, {
          filesystem,
          quiesce: () => {
            fenceEntered.resolve()
          },
          stop: async () => {
            controllerStopEntered.resolve()
            if (mode === "controller-failure") failStop()
            await controllerStopGate.promise
          },
        })
      }
      const handle = service.launchWorker<LinkedWorkerRequest>(context, {
        worker: new URL("./shared-caller-exec-worker.ts", import.meta.url).href,
        memoryGroup: "new",
        request: {
          module: context.module,
          args: context.request.argv,
          env: context.request.env,
          linkPlan: plan.linkPlan,
        },
        onMessage,
        cleanup: mode === "cleanup-failure" ? failStop : undefined,
      })
      const accepted = {
        async terminate() {
          adapterHandleStops++
          if (mode === "adapter-before-worker-failure") failStop()
          if (mode === "adapter-before-worker") {
            adapterEntered.resolve()
            await adapterGate.promise
          }
          await handle.terminate()
          adapterEntered.resolve()
          if (gatedAdapter) await adapterGate.promise
          if (mode === "adapter-handle-failure") failStop()
          adapterCleanupComplete = true
        },
      }
      return lateSource ? handleGate.promise.then(() => accepted) : accepted
    })
    const launch = (context: RuntimeProcessContext) => {
      target = context
      targetEntries++
      if (mode === "descriptors") {
        const root = context.descriptors.rootPreopen()
        assert.equal(context.descriptors.get(19), root)
        assert.equal(root?.rightsBase, 17n)
        assert.equal(root?.rightsInheriting, 19n)
        assert.equal(context.descriptors.get(21)?.preopen, undefined)
        const rootAlias = context.descriptors.get(21)
        assert(root?.resource.kind === "directory" && rootAlias?.resource.kind === "directory")
        assert.equal(rootAlias.resource.handle, root.resource.handle)
        const first = context.descriptors.get(7)!
        const second = context.descriptors.get(11)!
        assert.equal(first.description, second.description)
        assert.equal(first.rightsBase, 3n)
        assert.equal(second.rightsBase, 1n)
        assert(first.resource.kind === "file")
        assert.equal(first.resource.fdflags, 5)
        assert.equal(first.resource.append, true)
        const pipe = context.descriptors.get(17)!
        assert.equal(pipe.description, context.descriptors.get(23)?.description)
        assert(pipe.resource.kind === "pipe")
        assert.equal(pipe.resource.fdflags, 4)
        assert.equal(pipe.resource.tryWrite?.([new Uint8Array([73])]), 1)
        assert.deepEqual(context.descriptors.inheritable(), [7, 11, 17, 21, 23])
      }
      assert.equal("takeWorker" in service, true)
      assert.throws(
        () =>
          service.launchWorker(context, {
            worker: "forbidden",
            request: { module: context.module, args: [], env: {} },
          }),
        /host-only image/,
      )
      assert.throws(() => service.admitRootMemoryGroup(context.pid, plan), /host-only image/)
      context.started()
      targetEntered.resolve()
      void targetGate.promise.then(() => context.exit(137))
      const handle = { terminate: () => targetGate.resolve() }
      return mode === "target-acquisition" ? handleGate.promise.then(() => handle) : handle
    }
    const unregister =
      mode === "unclassified"
        ? runtime.registerAdapter("held-host", launch)
        : runtime.registerHostAdapter("held-host", (context, restricted) => {
            assert.equal("takeWorker" in restricted, false)
            return launch(context)
          })
    const empty = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
    const loading = Promise.withResolvers<WebAssembly.Module>()
    const loaderEntered = Promise.withResolvers<void>()
    runtime.registerProgram("/source", {
      adapter: "source",
      module: plan.module,
      cooperative: true,
    })
    runtime.registerProgram("/held-host", {
      adapter: "held-host",
      cooperative: true,
      module:
        mode === "registration"
          ? () => {
              loaderEntered.resolve()
              return loading.promise
            }
          : empty,
    })
    await runtime.filesystem.writeFile("/source", "registered", { mode: 0o755 })
    await runtime.filesystem.writeFile("/held-host", "registered", { mode: 0o755 })
    await runtime.filesystem.writeFile("/script", "#!/source\n", { mode: 0o755 })
    await runtime.filesystem.writeFile("/still-usable", "original runtime filesystem")
    const { service, supervisor, root, client, notices } = await adoptPipeRuntimeRoot(
      runtime,
      descriptors,
    )
    const owner = processOwner
    assert(owner)
    if (mode === "descriptors") {
      const parentPipes = new WorkerPipeHost({
        transport: root,
        registry: attachPipePublicationRegistry(workerProcessPipeRegistry(root)),
        // The pipe announces on the root image's attachment port, as every page-held root's
        // does; the spawn naming it is then asynchronous, so the page's join can forward it.
        notice: (handle) => ownerAttachmentPort(service.processOwner(root.pid)).postPipe(handle),
      })
      const endpoints = parentPipes.createPipe()
      descriptorPipe = endpoints[0]
      descriptors.openAt(9, endpoints[1], 0n, 0n)
    }
    const sourceSpawn = {
      executable: "/source",
      argv: ["source"],
      env: sourceEnvironment(mode),
      cwd: "/",
      job: -1,
      fds: mode === "descriptors" ? [{ parent: 9, child: 3 }] : [],
    }
    const pid =
      mode === "descriptors"
        ? await publishHostSpawn(client, root.pid, sourceSpawn)
        : client.spawn(root.pid, sourceSpawn)
    for (const message of notices) await service.runtimeMessage(message, root.pid)
    // The page attached the source's filesystem when it received the owner's launch.
    await owner.admitted(pid)
    sourceFilesystem = (service.transportFor(pid)!.data as { filesystem: FilesystemIdentity })
      .filesystem
    if (mode === "descriptors") descriptors.close(9)
    const starting = supervisor.start(pid)
    if (!lateSource) await starting
    await sourceReady.promise
    assert(source && sourceWorker)
    const admittedWorker = sourceWorker
    const admittedSource = source
    const admittedRuntime = runtime
    const originalRootPid = workerProcessState(service.transportFor(pid)!).rootPid
    const observer = captureProcessObserver(source.observation)
    const group = service.memoryGroupOf(pid)
    assert(group)
    const original = service.memoryGroups()
    const charge = original[0]?.committedBytes
    const workerTickets = () =>
      admittedRuntime.sharedMemory
        .snapshot()
        .holders.filter((holder) => holder.label === "guest-memory" && holder.scope === "worker")
    const originalTickets = workerTickets()
    const waiting = supervisor.waitForExit(root.pid, pid)
    let cancelled = false
    let disposing: Promise<void> | undefined
    const cancelSource = () => {
      if (cancelled) return
      cancelled = true
      if (mode.endsWith("dispose")) {
        disposing = admittedRuntime.dispose()
        void disposing.catch(() => {})
      } else supervisor.kill(pid, 9)
    }
    if (mode === "adapter-kill-before-stop") beforeStop = cancelSource
    if (mode === "filesystem-fence") {
      assert(sourceFilesystem)
      heldSection = new FilesystemSection(sourceFilesystem)
      heldSection.enter()
      sectionActive = true
    }
    sourceWorker.postMessage({ kind: "exec" })
    const settleLookup = async () => {
      if (mode === "filesystem-fence" || mode === "controller-fence") {
        await fenceEntered.promise
        assert.equal(targetEntries, 0)
        assert.equal(stopped.has(admittedWorker), false)
        assert.equal(service.memoryGroups()[0]?.committedBytes, charge)
        if (sectionActive) {
          heldSection!.exit()
          sectionActive = false
        }
        controllerStopGate.resolve()
      }
      if (lateSource) {
        await snapshot.promise
        assert.equal(targetEntries, 0)
        assert.equal(stopped.has(admittedWorker), false)
        assert.equal(service.memoryGroupOf(pid), group)
        if (mode === "late-adapter-dispose") cancelSource()
        handleGate.resolve()
        await starting
      }
      if (mode === "registration") {
        await loaderEntered.promise
        unregister()
        admittedRuntime.registerAdapter("held-host", () => {
          replacedRegistrationEntries++
          throw new Error("replacement registration must never enter")
        })
        loading.resolve(empty)
      }
    }
    await settleLookup()
    if (debt) {
      stopGate.resolve()
      controllerStopGate.resolve()
      // Retention follows the failed cleanup; the source's outcome follows the successor's
      // rollback. Neither orders the other, so wait for both.
      const outcome = source.outcome
      await settled(
        () => service.memoryGroups()[0]?.retained === 1 && Boolean(readOutcome(outcome)),
      )
      const exit = readOutcome(outcome)
      assert(exit)
      assert.equal(exit.kind, "signaled")
      assert.equal(exit.code, 9)
      assert.equal(service.memoryGroups()[0]?.committedBytes, charge)
      assert.equal(targetEntries, 0)
      assert.notEqual(observer.read().kind, "terminated")
      assert.equal(faulted, true)
      if (mode === "adapter-handle-failure" || mode === "adapter-before-worker-failure")
        assert.equal(stopped.has(admittedWorker), true)
      assert(workerTickets().some((holder) => holder.state === "debt"))
      return {
        mode,
        outcome: "PASS",
        exit,
        retained: true,
        cleanup,
        finalObservation: observer.read(),
        durationMs: performance.now() - start,
      }
    }
    const finishPositive = async () => {
      if (mode === "adapter-before-worker") {
        await Promise.race([
          adapterEntered.promise,
          targetEntered.promise.then(() => {
            throw new Error("target entered before accepted adapter cleanup")
          }),
        ])
        assert.equal(stopped.has(admittedWorker), false)
        assert.equal(service.memoryGroupOf(pid), group)
        adapterGate.resolve()
      }
      await Promise.race([
        stopEntered.promise,
        rejected.promise.then(() => {
          throw new Error("shared caller was rejected before native stop")
        }),
      ])
      assert.equal(stopped.has(admittedWorker), false)
      assert.equal(owner.memoryGroupOf(pid), group)
      assert.equal(owner.memoryGroups()[0]?.committedBytes, charge)
      assert.equal(owner.memoryGroups()[0]?.members, 1)
      assert.equal(targetEntries, 0)
      if (!cancelled) assert.equal(owner.transportFor(pid)?.generation, 1)
      assert.equal(observer.read().kind, cancelled ? "selected" : "pending")
      if (mode === "descriptors") assert.equal(descriptorPipe?.tryRead([new Uint8Array(1)]), -6)
      stopGate.resolve()
      if (gatedAdapter) {
        await Promise.race([
          adapterEntered.promise,
          targetEntered.promise.then(() => {
            throw new Error("target entered before accepted adapter cleanup")
          }),
        ])
        assert.equal(owner.memoryGroupOf(pid), group)
        assert.equal(owner.memoryGroups()[0]?.committedBytes, charge)
        assert.equal(targetEntries, 0)
        assert.equal(adapterHandleStops, 1)
        assert.equal(adapterCleanupComplete, false)
        if (!cancelled) assert.deepEqual(workerTickets(), originalTickets)
        assert.equal(observer.read().kind, cancelled ? "selected" : "pending")
        if (mode === "adapter-handle-kill" || mode === "adapter-handle-dispose") cancelSource()
        assert.equal(owner.memoryGroupOf(pid), group)
        assert.equal(owner.memoryGroups()[0]?.committedBytes, charge)
        assert.notEqual(observer.read().kind, "terminated")
        adapterGate.resolve()
      }
      if (mode === "controller-stop") {
        await controllerStopEntered.promise
        assert.equal(stopped.has(admittedWorker), true)
        assert.equal(targetEntries, 0)
        assert.equal(service.memoryGroupOf(pid), group)
        assert.equal(service.memoryGroups()[0]?.committedBytes, charge)
        controllerStopGate.resolve()
      }
      if (cancelled) return
      await targetEntered.promise
      assert(target)
      assert.equal(adapterHandleStops, 1)
      assert.equal(adapterCleanupComplete, true)
      assert.equal(target.pid, admittedSource.pid)
      assert.equal(target.parentPid, admittedSource.parentPid)
      assert.equal(target.job, admittedSource.job)
      assert.equal(workerProcessState(service.transportFor(pid)!).rootPid, originalRootPid)
      assert.equal(target.generation, admittedSource.generation + 1)
      assert.equal(stopped.has(admittedWorker), true)
      assert.equal(service.memoryGroupOf(pid), undefined)
      assert.deepEqual(service.memoryGroups(), [])
      assert.equal(service.transportFor(pid)?.generation, 2)
      assert.equal(supervisor.wait(root.pid, pid), null)
      assert.deepEqual(observer.read(), { kind: "pending" })
      if (mode === "descriptors") {
        const data = new Uint8Array(1)
        assert.equal(descriptorPipe?.tryRead([data]), 1)
        assert.equal(data[0], 73)
        assert.equal(descriptorPipe?.tryRead([data]), -6)
      }
      targetGate.resolve()
      handleGate.resolve()
    }
    if (negative) {
      await rejected.promise
      assert.equal(service.transportFor(pid)?.generation, 1)
      assert.deepEqual(service.memoryGroups(), original)
      assert.equal(targetEntries, 0)
      assert.deepEqual(observer.read(), { kind: "pending" })
      sourceWorker.postMessage({ kind: "release" })
    } else await finishPositive()
    const exit = await waiting
    assert.equal(exit.kind, cancelled ? "signaled" : "exited")
    const normalExitCode = negative ? 0 : 137
    assert.equal(exit.code, cancelled ? 9 : normalExitCode)
    while (observer.read().kind !== "terminated")
      await new Promise((resolve) => setTimeout(resolve, 1))
    assert.equal(observer.read().kind, "terminated")
    assert.equal(replacedRegistrationEntries, 0)
    assert.equal(targetEntries, negative || cancelled ? 0 : 1)
    await disposing
    if (mode === "descriptors") assert.equal(descriptorPipe?.tryRead([new Uint8Array(1)]), 0)
    return {
      mode,
      outcome: "PASS",
      exit,
      targetEntries,
      sourceNativeReturned: stopped.has(admittedWorker),
      adapterHandleStops,
      adapterCleanupComplete,
      groupsBefore: original,
      identity: {
        pid,
        parentPid: admittedSource.parentPid,
        rootPid: originalRootPid,
        job: admittedSource.job,
        generationBefore: admittedSource.generation,
        generationAfter: target?.generation ?? admittedSource.generation,
      },
      cleanup,
      finalObservation: observer.read(),
      durationMs: performance.now() - start,
    }
  }
  const stopRemainingWorkers = async () => {
    for (const worker of workers) {
      if (stopped.has(worker)) continue
      await Reflect.apply(nativeTerminate, worker, [])
      stopped.add(worker)
    }
  }
  let deadline: ReturnType<typeof setTimeout> | undefined
  const releaseGates = () => {
    retiring = true
    clearTimeout(deadline)
    stopGate.resolve()
    controllerStopGate.resolve()
    handleGate.resolve()
    adapterGate.resolve()
    if (sectionActive) heldSection?.exit()
    targetGate.resolve()
    sourceWorker?.postMessage({ kind: "release" })
  }
  const disarm = onAbandonedTest(async () => {
    restoreWorker()
    releaseGates()
    descriptors.dispose()
    descriptorPipe?.close()
    for (const worker of allWorkers) await Reflect.apply(nativeTerminate, worker, [])
  })
  try {
    return await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error("shared exec 60 second hang cap")), 60000)
      }),
    ])
  } finally {
    releaseGates()
    try {
      const disposing = runtime?.dispose()
      const expectRejection = debt && faulted
      await (expectRejection ? assert.rejects(disposing!) : disposing)
      cleanup.runtimeDisposed = !expectRejection
    } finally {
      descriptors.dispose()
      descriptorPipe?.close()
      await stopRemainingWorkers()
      restoreWorker()
      disarm()
    }
    assert.equal(stopped.size, workers.length)
    if (!debt || mode === "adapter-handle-failure" || mode === "adapter-before-worker-failure")
      assert.equal(adapterHandleStops, 1)
    if (!debt) assert.equal(adapterCleanupComplete, true)
    cleanup.createdWorkers = workers.length
    cleanup.nativeReturns = stopped.size
  }
}

/** Poll each millisecond until `check` holds; the control process's own timeout caps it. */
async function settled(check: () => boolean): Promise<void> {
  while (!check()) await new Promise((resolve) => setTimeout(resolve, 1))
}
