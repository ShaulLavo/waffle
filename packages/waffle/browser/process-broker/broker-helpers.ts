import type { MemberLease } from "../../group/state.js"
import { directoryProcesses } from "../../proc/directory.js"
import { joinStarted, type StartedPart } from "../../proc/supervisor/join-started.js"
import type { SpawnFinalizer } from "../../proc/supervisor/spawn-finalizer.js"
import { ProcessErrno, ProcessError } from "../../proc/types.js"
import { attemptEach } from "../../proc/worker-broker.js"
import { workerProcessDirectoryId, type WorkerProcessTransport } from "../../proc/worker-client.js"
import type { VfsIdentity as FilesystemIdentity } from "../../vfs/runtime-bridge.js"
import type { ProcessController, ProcessFilesystem, RuntimeLaunch } from "./contracts.js"
import { filesystemIdentity } from "./descriptor-transport.js"
import {
  nativeStopHandle,
  type NativeObservationOwner,
  type NativeStopHandle,
} from "./native-consumers.js"

export function processLifetimeKey(transport: WorkerProcessTransport): string {
  return `${workerProcessDirectoryId(transport)}:${transport.slot}:${transport.pid}`
}

export function findRuntimeProcessLifetime(
  roots: Iterable<WorkerProcessTransport>,
  pid: number,
): string | undefined {
  for (const root of roots) {
    const state = Array.from(directoryProcesses(root.directory)).find((entry) => entry.pid === pid)
    if (state) return `${workerProcessDirectoryId(root)}:${state.slot}:${pid}`
  }
  return undefined
}

export function getOrCreateLaunchState(
  states: WeakMap<object, RuntimeLaunch>,
  context: object,
): RuntimeLaunch {
  let launch = states.get(context)
  if (!launch) {
    launch = { active: false }
    states.set(context, launch)
  }
  return launch
}

export function createControllerRevocation(
  filesystem: ProcessFilesystem,
  controller: ProcessController,
): () => void {
  let revoked = false
  return () => {
    if (revoked) return
    revoked = true
    if (controller.filesystem) filesystem.revoke(controller.filesystem)
    controller.revoke?.()
  }
}

export function retireDisposedControllersMap(
  controllers: ReadonlyMap<number, ProcessController>,
  failed: ReadonlySet<ProcessController>,
  retainedRoots: ReadonlySet<number>,
  skip: (pid: number) => boolean,
  errors: unknown[],
): void {
  for (const [pid, controller] of controllers) {
    if (failed.has(controller) || retainedRoots.has(pid) || skip(pid)) continue
    try {
      controller.retired?.()
    } catch (error) {
      errors.push(error)
    }
  }
}

export function revokeRootProcess(
  entries: Iterable<readonly [number, WorkerProcessTransport]>,
  pid: number,
  directoryId: string | undefined,
  onMatch: (rootPid: number) => void,
): void {
  for (const [rootPid, transport] of entries) {
    if (directoryId !== undefined && workerProcessDirectoryId(transport) !== directoryId) continue
    for (const state of directoryProcesses(transport.directory)) {
      if (state.pid === pid) {
        onMatch(rootPid)
        return
      }
    }
  }
}

export function collectPendingFences(
  tablePids: Iterable<number>,
  controllerPids: Iterable<number>,
  statePids: Iterable<number>,
): Set<number> {
  return new Set(Array.from(tablePids).concat(Array.from(controllerPids), Array.from(statePids)))
}

async function stopObservationOwners(
  owners: Iterable<NativeObservationOwner>,
  errors: unknown[],
): Promise<void> {
  for (const owner of Array.from(owners)) {
    const failures = await owner.stopAll()
    for (const failure of failures) if (!errors.includes(failure)) errors.push(failure)
  }
}

async function settleNoWorkerFinalizers(
  tracked: Set<SpawnFinalizer>,
  errors: unknown[],
): Promise<void> {
  const finalizers = Array.from(tracked)
  tracked.clear()
  for (const result of await Promise.allSettled(finalizers.map((finalizer) => finalizer.done))) {
    if (result.status === "rejected" && !errors.includes(result.reason)) errors.push(result.reason)
  }
}

export function clearBrokerRootMaps(
  pid: number,
  controller: ProcessController | undefined,
  maps: {
    readonly controllers: Map<number, ProcessController>
    readonly capturedControllerStops: ReadonlyMap<number, () => void | Promise<void>>
    readonly retainedRootStops: Map<number, ProcessController>
    readonly capturedControllerRevocations: Map<number, () => void>
    readonly quiescedControllers: Set<number>
    readonly revokedControllers: Set<number>
    readonly fences: Map<number, Promise<void>>
  },
): void {
  if (controller && maps.capturedControllerStops.has(pid))
    maps.retainedRootStops.set(pid, controller)
  maps.controllers.delete(pid)
  maps.capturedControllerRevocations.delete(pid)
  maps.quiescedControllers.delete(pid)
  maps.revokedControllers.delete(pid)
  maps.fences.delete(pid)
}

export function deletePidFromMaps(
  pid: number,
  maps: readonly { delete(key: number): unknown }[],
): void {
  for (const map of maps) map.delete(pid)
}

export function stopManagedController(options: {
  readonly pid: number
  readonly controller: ProcessController
  readonly nativeStop: NativeStopHandle | undefined
  readonly capturedStop: (() => void | Promise<void>) | undefined
  readonly quiesce: () => void | Promise<void>
  readonly settleRoot: (group: MemberLease) => void
  readonly deleteStopping: () => void
  readonly retireChild: () => void
}): Promise<void> {
  const stop = options.nativeStop?.terminate ?? options.capturedStop
  const group = options.nativeStop?.membership()
  return Promise.resolve(options.quiesce())
    .then(() => stop?.())
    .then(() => {
      if (group) options.settleRoot(group)
      options.deleteStopping()
      options.retireChild()
    })
}

/**
 * A process's fence. Every part it begins is joined, even when a later part throws synchronously:
 * the throw is the fence's rejection, and an earlier part's own rejection is still observed. A
 * threaded process's fence is its thread fence alone; any other joins its command exec last.
 */
export function buildProcessFence(options: {
  readonly revokeController: () => void
  /** Begins a threaded process's fence parts; false for a process without threads. */
  readonly threadFence: (pending: StartedPart[]) => boolean
  readonly adapterQuiesce: () => StartedPart
  readonly controllerFilesystemFence: () => StartedPart
  readonly imageFilesystemFence: () => StartedPart
  readonly joinCommandExec: () => StartedPart
}): void | Promise<void> {
  const fence = { threaded: false }
  const started = joinStarted((pending) => {
    options.revokeController()
    fence.threaded = options.threadFence(pending)
    if (fence.threaded) return
    pending.push(options.adapterQuiesce())
    pending.push(options.controllerFilesystemFence())
    pending.push(options.imageFilesystemFence())
  })
  if (fence.threaded) return started
  const join = options.joinCommandExec
  return started ? started.then(() => join()) : join()
}

export function takeControllerBindings(
  pid: number,
  maps: {
    readonly controllers: ReadonlyMap<number, ProcessController>
    readonly quiescedControllers: Set<number>
    readonly revokedControllers: Set<number>
    readonly capturedControllerRevocations: Map<number, () => void>
    readonly capturedControllerStops: ReadonlyMap<number, () => void | Promise<void>>
    readonly controllerNativeStops: ReadonlyMap<number, NativeStopHandle>
    readonly controllerNativeReturns: ReadonlyMap<
      number,
      import("./native-consumers.js").NativeReturnFollowers
    >
    readonly fences: ReadonlyMap<number, Promise<void>>
    readonly controllerStops: Map<number, { pending: Promise<void>; controllerStop: boolean }>
  },
) {
  const controller = maps.controllers.get(pid)
  const controllerQuiet = maps.quiescedControllers.has(pid)
  maps.quiescedControllers.delete(pid)
  maps.revokedControllers.delete(pid)
  const revokeController = maps.capturedControllerRevocations.get(pid)
  maps.capturedControllerRevocations.delete(pid)
  const bindings = {
    controller,
    controllerQuiet,
    revokeController,
    capturedControllerStop: maps.capturedControllerStops.get(pid),
    controllerNativeStop: maps.controllerNativeStops.get(pid),
    controllerNativeReturn: maps.controllerNativeReturns.get(pid),
    fence: maps.fences.get(pid),
    controllerStopping: maps.controllerStops.get(pid),
  }
  maps.controllerStops.delete(pid)
  return bindings
}

export function collectDisposalStopTasks(options: {
  readonly imageStops: readonly Promise<void>[]
  readonly controllers: ReadonlyMap<number, ProcessController>
  readonly retainedRootStops: ReadonlyMap<number, ProcessController>
  readonly controllerStops: ReadonlyMap<number, { readonly pending: Promise<void> }>
  readonly pendingLaunches: ReadonlyMap<number, { readonly settled: Promise<void> }>
  readonly imageLaunches: readonly { readonly pending?: { readonly settled: Promise<void> } }[]
  readonly physicalHandles: Promise<void> | undefined
  readonly stopController: (pid: number, controller: ProcessController) => Promise<void>
}): Promise<void>[] {
  const stops = options.imageStops.concat(
    Array.from(options.controllers, ([pid, controller]) => options.stopController(pid, controller)),
    Array.from(options.retainedRootStops, ([pid, controller]) =>
      options.stopController(pid, controller),
    ),
    Array.from(options.controllerStops.values(), (stopping) => stopping.pending),
    Array.from(options.pendingLaunches.values(), (launch) => launch.settled).concat(
      options.imageLaunches.map((launch) => launch.pending?.settled ?? Promise.resolve()),
    ),
  )
  if (options.physicalHandles) stops.push(options.physicalHandles)
  return stops
}

/**
 * Begins every pending fence on suspension. `report` receives each fence that fails with its
 * failure, so the caller can leave a fence another owner reports to that owner.
 */
export function runSuspendFences(
  pids: Iterable<number>,
  quiesce: (pid: number) => void | Promise<void>,
  fences: Map<number, Promise<void>>,
  report: (fence: Promise<void>, error: unknown) => void,
): void {
  for (const pid of pids) {
    try {
      const pending = quiesce(pid)
      if (pending) void pending.catch((error) => report(pending, error))
    } catch (error) {
      fences.set(pid, Promise.reject(error))
    }
  }
}

export function revokeAllControllers(
  pids: Iterable<number>,
  revoke: (pid: number) => void,
  report: (error: unknown) => void,
): void {
  for (const pid of pids) {
    try {
      revoke(pid)
    } catch (error) {
      report(error)
    }
  }
}

export function wrapExternalLaunchHandle(options: {
  readonly pid: number
  readonly ownedHandle: NativeStopHandle
  readonly controllerStop: () => NativeStopHandle | undefined
  readonly onComplete: () => void
  readonly onSettled: () => void
  readonly trackStopping: (stopping: Promise<void>) => void
  readonly deleteStopping: () => void
}): import("../../proc/types.js").ProcessHandle {
  return {
    terminate: () => {
      let pending: void | Promise<void>
      let stopped: void | Promise<void> = undefined
      try {
        stopped = options.ownedHandle.terminate()
        const stopController = options.controllerStop()
        const stopCapturedController = () => stopController?.terminate()
        pending = stopped ? stopped.then(stopCapturedController) : stopCapturedController()
      } catch (error) {
        // The synchronous failure is the termination's failure; an owned stop already under way
        // still settles, and its own rejection is observed rather than left unhandled.
        if (stopped) void stopped.catch(() => {})
        options.onSettled()
        throw error
      }
      if (pending) {
        const stopping = pending
          .then(() => {
            options.deleteStopping()
            options.onComplete()
          })
          .finally(options.onSettled)
        options.trackStopping(stopping)
        return stopping
      }
      options.onComplete()
      options.onSettled()
    },
  }
}

export function retireBrokerChildController(
  pid: number,
  child: { readonly controller?: ProcessController } | undefined,
  maps: {
    readonly controllers: Map<number, ProcessController>
    readonly capturedControllerRevocations: Map<number, () => void>
    readonly quiescedControllers: Set<number>
    readonly revokedControllers: Set<number>
    readonly fences: Map<number, Promise<void>>
  },
  releaseAcquired: () => void,
  report: (error: unknown) => void,
): void {
  const controller = child?.controller ?? maps.controllers.get(pid)
  if (!child) {
    maps.controllers.delete(pid)
    maps.capturedControllerRevocations.delete(pid)
    maps.fences.delete(pid)
  }
  maps.quiescedControllers.delete(pid)
  maps.revokedControllers.delete(pid)
  releaseAcquired()
  try {
    controller?.retired?.()
  } catch (error) {
    report(error)
  }
}

export function captureBrokerConsumerStop(
  owner: NativeObservationOwner | undefined,
  stop: () => void | Promise<void>,
  onReturned?: () => void,
): NativeStopHandle {
  if (!owner) throw new ProcessError(ProcessErrno.SRCH, "Root is not admitted")
  const returned = owner.acquire()
  const handle = nativeStopHandle(
    { terminate: stop },
    () => {
      owner.removeStop(handle)
      onReturned?.()
      returned()
    },
    () => owner.close(),
    (error) => owner.fail(error),
  )
  owner.addStop(handle)
  return handle
}

export function clearDisposedBrokerState(
  maps: readonly { clear(): void }[],
  cleanup: {
    readonly disposeForkPrecommit: () => void
    readonly closeWatches: () => void
    readonly observationOwners: Iterable<NativeObservationOwner>
    readonly stopTracking: () => void
  },
): void {
  clearDisposedMaps(maps)
  cleanup.disposeForkPrecommit()
  cleanup.closeWatches()
  closeDisposedObservationOwners(cleanup.observationOwners)
  cleanup.stopTracking()
}

export async function finalizeStoppedBrokerProcess(
  pid: number,
  stopped: Promise<void> | undefined,
  hooks: {
    readonly nativeLaunchReturns: Map<number, () => void>
    readonly observationOwners: ReadonlyMap<number, NativeObservationOwner>
    readonly collect: () => void
    readonly revoke: () => void
    readonly forgetStop: () => void
    readonly releaseAcquired: () => void
  },
): Promise<void> {
  if (!stopped) return
  await stopped
  const returned = hooks.nativeLaunchReturns.get(pid)
  hooks.nativeLaunchReturns.delete(pid)
  returned?.()
  hooks.observationOwners.get(pid)?.close()
  hooks.collect()
  hooks.revoke()
  hooks.forgetStop()
  hooks.releaseAcquired()
}

export async function completeBrokerRootExit(
  pid: number,
  code: number,
  hooks: {
    readonly revoke: () => void
    readonly activation: Promise<import("../../proc/supervisor.js").ProcessSupervisor> | undefined
    readonly supervisor: () => import("../../proc/supervisor.js").ProcessSupervisor | undefined
    readonly reserved: () =>
      | { readonly outcome: import("../../proc/outcome.js").OutcomeWord }
      | undefined
    readonly claim: (outcome: import("../../proc/outcome.js").OutcomeWord, code: number) => void
    readonly quiesce: () => void | Promise<void>
    readonly confirm: () => void
    readonly complete: () => void
    readonly closeObservation: () => void
    readonly retireRoots: () => void
    readonly report: (error: unknown) => void
  },
): Promise<void> {
  hooks.revoke()
  if (!hooks.activation) {
    const root = hooks.reserved()
    if (root) hooks.claim(root.outcome, code)
    await hooks.quiesce()
    hooks.confirm()
    if (root) hooks.complete()
    hooks.closeObservation()
    hooks.retireRoots()
    return
  }
  let supervisor: import("../../proc/supervisor.js").ProcessSupervisor | undefined
  try {
    supervisor = await hooks.activation
  } catch (error) {
    hooks.report(error)
    supervisor = hooks.supervisor()
  }
  if (supervisor?.get(pid)) {
    supervisor.exit(pid, code)
    await supervisor.waitForExit(0, pid)
  } else await hooks.quiesce()
  hooks.confirm()
  if (hooks.reserved()) hooks.complete()
  hooks.closeObservation()
  hooks.retireRoots()
}

function clearDisposedMaps(maps: readonly { clear(): void }[]): void {
  for (const map of maps) map.clear()
}

function closeDisposedObservationOwners(owners: Iterable<NativeObservationOwner>): void {
  for (const owner of owners) {
    if (owner.deferred) owner.abandon()
    else owner.close()
  }
}

async function collectSettledStopErrors(
  stops: readonly Promise<void>[],
  errors: unknown[],
): Promise<void> {
  for (const result of await Promise.allSettled(stops)) {
    if (result.status === "rejected") errors.push(result.reason)
  }
}

async function finalizeDisposedStops(
  pids: Iterable<number>,
  finalize: (pid: number) => Promise<void>,
  errors: unknown[],
): Promise<void> {
  for (const pid of Array.from(pids)) {
    try {
      await finalize(pid)
    } catch (error) {
      if (!errors.includes(error)) errors.push(error)
    }
  }
}

export async function quiesceUnstartedTransport(
  transport: WorkerProcessTransport,
  acquired: boolean,
  filesystemOwner: ProcessFilesystem,
  quiesceProcess: (pid: number) => void | Promise<void>,
  collectProcess: (pid: number, directoryId: string) => void,
): Promise<void> {
  let filesystem: FilesystemIdentity | undefined
  try {
    filesystem = filesystemIdentity(transport)
  } catch (error) {
    // Invalid metadata proves nothing about an acquired consumer, but foreign PID
    // aliases never inherit a local lifetime's physical cleanup obligations.
    if (acquired) throw error
  }
  const pending: Promise<void>[] = []
  if (filesystem) {
    filesystemOwner.revoke(filesystem)
    pending.push(filesystemOwner.quiesce(filesystem))
  }
  if (acquired) pending.push(Promise.resolve(quiesceProcess(transport.pid)))
  await Promise.all(pending)
  collectProcess(transport.pid, workerProcessDirectoryId(transport))
}

export function stopDisposalControllerRecord(options: {
  readonly controller: ProcessController
  readonly failed: Set<ProcessController>
  readonly stopping?: { readonly pending: Promise<void>; readonly controllerStop: boolean }
  readonly nativeStop?: NativeStopHandle
  readonly capturedStop?: () => void | Promise<void>
  readonly ownsConsumer: boolean
  readonly settleRoot: (group: MemberLease) => void
  readonly rootStopped: () => void
  readonly allocationFailed: (error: unknown) => void
}): Promise<void> {
  const { controller, failed, stopping, nativeStop, capturedStop, ownsConsumer } = options
  const pending = stopping?.controllerStop
    ? stopping.pending
    : Promise.resolve().then(() => capturedStop?.())
  const group = ownsConsumer ? nativeStop?.membership() : undefined
  return pending
    .then(() => {
      if (group) options.settleRoot(group)
      if (ownsConsumer) options.rootStopped()
    })
    .catch((error) => {
      group?.failed()
      if (ownsConsumer) options.allocationFailed(error)
      failed.add(controller)
      throw error
    })
}

export interface BrokerDisposalContext {
  readonly suspend: () => void
  readonly activation?: Promise<unknown>
  readonly disposeSupervisor: () => void
  readonly fenceAndSweep: () => Promise<void>
  readonly fenceReceipts: () => Promise<void>
  readonly quiesce: () => Promise<void>
  readonly pendingLaunches: ReadonlyMap<number, { readonly acquired: Promise<unknown> }>
  readonly imageLaunches: () => readonly {
    readonly pending?: { readonly acquired: Promise<unknown> }
  }[]
  readonly retireFencedProcesses: () => Promise<void> | undefined
  readonly collectStops: (
    physicalHandles: Promise<void> | undefined,
    failed: Set<ProcessController>,
  ) => Promise<void>[]
  readonly disposePipes: () => void
  readonly imageStops: () => Iterable<number>
  readonly finalizeProcess: (pid: number) => Promise<void>
  readonly observationOwners: () => Iterable<NativeObservationOwner>
  readonly retireDisposedControllers: (
    failed: ReadonlySet<ProcessController>,
    errors: unknown[],
  ) => void
  readonly unsettledGroupMembers: () => number
  readonly retirementGate: {
    readonly resolve: () => void
    readonly reject: (reason?: unknown) => void
  }
  readonly noWorkerFinalizers: Set<SpawnFinalizer>
  readonly retryGroupSeals: () => void
  readonly clearState: () => void
  readonly report: (error: unknown) => void
}

export async function disposeBrokerProcesses(ctx: BrokerDisposalContext): Promise<void> {
  const errors = attemptEach([() => ctx.suspend()])
  if (ctx.activation) {
    try {
      await ctx.activation
    } catch (error) {
      ctx.report(error)
    }
    ctx.disposeSupervisor()
  }
  await ctx.fenceAndSweep()
  try {
    await ctx.fenceReceipts()
  } catch (error) {
    errors.push(error)
  }
  await ctx.quiesce()
  // A controller stop may release a physical handle, but cannot consume authority
  // before a pending launcher acquires it. Then settle both stops before retirement.
  await Promise.all(
    Array.from(ctx.pendingLaunches.values(), (launch) => launch.acquired).concat(
      ctx.imageLaunches().map((launch) => launch.pending?.acquired ?? Promise.resolve()),
    ),
  )
  const physicalHandles = ctx.retireFencedProcesses()
  // Suspension freezes every owned pipe cursor; the filesystem fence above is still
  // mandatory. Attempt and settle every physical stop even if another consumer fails.
  const failedControllers = new Set<ProcessController>()
  const stops = ctx.collectStops(physicalHandles, failedControllers)
  await collectSettledStopErrors(stops, errors)
  try {
    ctx.disposePipes()
  } catch (error) {
    errors.push(error)
  }
  await finalizeDisposedStops(ctx.imageStops(), ctx.finalizeProcess, errors)
  await stopObservationOwners(ctx.observationOwners(), errors)
  ctx.retireDisposedControllers(failedControllers, errors)
  const unsettled = ctx.unsettledGroupMembers()
  if (unsettled)
    errors.push(new Error(`${unsettled} memory group members have no proven physical stop`))
  if (errors.length) {
    const failure = new AggregateError(errors, "Process broker cleanup failed")
    ctx.retirementGate.reject(failure)
    throw failure
  }
  ctx.retirementGate.resolve()
  await settleNoWorkerFinalizers(ctx.noWorkerFinalizers, errors)
  ctx.retryGroupSeals()
  if (errors.length) throw new AggregateError(errors, "Process broker cleanup failed")
  ctx.clearState()
}
