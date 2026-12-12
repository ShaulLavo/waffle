import { IMAGE_INACTIVE, ParkLaneWord, parkLaneUserTicks } from "../../core/control/park-lane.js"
import { clockTicks, MAX_USER_TICKS } from "../../core/control/clock-ticks.js"
import { WASM_MEMORY_NAME, WasmJsKind } from "../../memory/wasm-format.js"
import type { GroupMember, GroupMemberHooks } from "../../group/member.js"
import {
  controlLoad,
  controlStore,
  controlWait,
  OWNER_DOORBELL_KICK_ARMED,
  OWNER_DOORBELL_SEQ,
  type ControlCells,
} from "../../proc/control.js"
import {
  atomicsAdd,
  atomicsStore,
  atomicsLoad,
  atomicsNotify,
  atomicsWait,
  observeWorkerParks,
  Int32ArrayConstructor,
  postCoalescedPortKick,
} from "../../proc/intrinsics.ts"
import { JOB_STOP_ACK_FUTEX, jobStopToken } from "../../proc/signals.js"
import { ExecutableFormatError } from "../../proc/start-failure.js"
import { fsErrno, type VfsRuntimeClient as FilesystemClient } from "../../vfs/runtime-bridge.js"
import type { RuntimeWorkerRequest, WorkerBindingsContext, WorkerExecutor } from "../worker.js"

interface JobStopState {
  jobStop?: ControlCells
  jobStopAck?: ControlCells
  directoryWake?: Int32Array
  parkWord?: Int32Array
}

export interface JobStopController {
  bind(
    jobStop: ControlCells | undefined,
    jobStopAck: ControlCells | undefined,
    directoryWake: Int32Array | undefined,
    parkWord?: Int32Array,
  ): void
  clear(): void
  isStopped(): boolean
  parkWhileStopped(): void
  /** Publishes futex sentinel and rechecks stop; returns false if a stop raced entry. */
  onFutexWaitEnter(): boolean
  onFutexWaitExit(): void
}

function ringDoorbell(doorbell: Int32Array | undefined, kickPort: MessagePort | undefined): void {
  if (!doorbell) return
  atomicsAdd(doorbell, OWNER_DOORBELL_SEQ, 1)
  atomicsNotify(doorbell, OWNER_DOORBELL_SEQ)
  postCoalescedPortKick(doorbell, OWNER_DOORBELL_KICK_ARMED, kickPort)
}

const min = Math.min

/** Charge only time between resume and the next park. Keep fractions across short runs. */
export function startWorkerClock(
  lane: SharedArrayBuffer,
  laneId: number,
  doorbellBuffer: SharedArrayBuffer,
  kickPort: MessagePort | undefined,
  now: () => number,
): () => void {
  const ticks = parkLaneUserTicks(lane)
  const words = new Int32ArrayConstructor(lane)
  atomicsStore(words, ParkLaneWord.ACTIVITY, laneId)
  const doorbell = new Int32ArrayConstructor(doorbellBuffer)
  let entered = now()
  let elapsed = 0
  let published = 0
  const report = () => {
    elapsed += now() - entered
    const next = min(MAX_USER_TICKS, clockTicks(elapsed))
    if (next <= published) return
    published = next
    atomicsStore(ticks, 0, next)
    ringDoorbell(doorbell, kickPort)
  }
  observeWorkerParks({
    park: () => {
      report()
      atomicsStore(words, ParkLaneWord.ACTIVITY, -laneId)
    },
    resume: () => {
      entered = now()
      atomicsStore(words, ParkLaneWord.ACTIVITY, laneId)
    },
  })
  return () => {
    observeWorkerParks(undefined)
    report()
    atomicsStore(words, ParkLaneWord.ACTIVITY, IMAGE_INACTIVE)
  }
}

function ackStopToken(
  jobStopAck: ControlCells,
  token: number,
  doorbell: Int32Array | undefined,
  kickPort: MessagePort | undefined,
): void {
  if (controlLoad(jobStopAck, 0) === token) return
  controlStore(jobStopAck, 0, token)
  ringDoorbell(doorbell, kickPort)
}

function stepStopPark(
  jobStop: ControlCells,
  jobStopAck: ControlCells,
  waitWord: Int32Array | undefined,
  doorbell: Int32Array | undefined,
  kickPort: MessagePort | undefined,
  checkFatal: () => void,
  word: number,
): number {
  const token = jobStopToken(word)
  const wakeSeq = waitWord ? atomicsLoad(waitWord, 0) : 0
  ackStopToken(jobStopAck, token, doorbell, kickPort)
  checkFatal()
  const latest = controlLoad(jobStop, 0)
  if (latest === 0 || latest !== word) return latest
  if (waitWord) atomicsWait(waitWord, 0, wakeSeq)
  else controlWait(jobStop, 0, word)
  checkFatal()
  return controlLoad(jobStop, 0)
}

function parkOneStopCycle(
  jobStop: ControlCells,
  jobStopAck: ControlCells,
  waitWord: Int32Array | undefined,
  doorbell: Int32Array | undefined,
  kickPort: MessagePort | undefined,
  checkFatal: () => void,
): void {
  let word = controlLoad(jobStop, 0)
  if (word === 0) return
  try {
    while (word !== 0) {
      word = stepStopPark(jobStop, jobStopAck, waitWord, doorbell, kickPort, checkFatal, word)
    }
  } finally {
    controlStore(jobStopAck, 0, 0)
  }
}

export function createJobStopController(
  doorbellBuffer: SharedArrayBuffer | undefined,
  canAcknowledgeStop: () => boolean,
  checkFatal: () => void,
  kickPort?: MessagePort,
): JobStopController {
  const doorbell = doorbellBuffer ? new Int32ArrayConstructor(doorbellBuffer) : undefined
  const state: JobStopState = {}
  return {
    bind(jobStop, jobStopAck, directoryWake, parkWord) {
      state.jobStop = jobStop
      state.jobStopAck = jobStopAck
      state.directoryWake = directoryWake
      state.parkWord = parkWord
    },
    clear() {
      state.jobStop = undefined
      state.jobStopAck = undefined
      state.directoryWake = undefined
      state.parkWord = undefined
    },
    isStopped() {
      return (
        canAcknowledgeStop() && state.jobStop !== undefined && controlLoad(state.jobStop, 0) !== 0
      )
    },
    parkWhileStopped() {
      if (!canAcknowledgeStop() || !state.jobStop || !state.jobStopAck) return
      const waitWord = state.parkWord ?? state.directoryWake
      while (controlLoad(state.jobStop, 0) !== 0) {
        parkOneStopCycle(state.jobStop, state.jobStopAck, waitWord, doorbell, kickPort, checkFatal)
        checkFatal()
      }
    },
    onFutexWaitEnter() {
      if (!state.jobStop || !state.jobStopAck) return true
      controlStore(state.jobStopAck, 0, JOB_STOP_ACK_FUTEX)
      if (controlLoad(state.jobStop, 0) === 0) return true
      controlStore(state.jobStopAck, 0, 0)
      return false
    },
    onFutexWaitExit() {
      if (state.jobStopAck) controlStore(state.jobStopAck, 0, 0)
    },
  }
}

function spinSlice(perfNow: () => number, slice: number): void {
  const end = perfNow() + slice
  while (perfNow() < end) {
    /* worker-local spin when SharedArrayBuffer is unavailable */
  }
}

/** Park once until `ms` elapses or `parkWord` is woken by a signal, stop, or exit. */
export function parkWorkerSleep(
  ms: number,
  parkWord: Int32Array | null,
  perfNow: () => number,
  checkActive: () => void,
): void {
  checkActive()
  if (ms <= 0) return
  const deadline = perfNow() + ms
  for (;;) {
    const seq = parkWord ? atomicsLoad(parkWord, 0) : 0
    checkActive()
    const remaining = deadline - perfNow()
    if (remaining <= 0) break
    if (parkWord) atomicsWait(parkWord, 0, seq, remaining)
    else spinSlice(perfNow, Math.min(remaining, 10))
    checkActive()
  }
}

function validateDirectModuleExports(
  module: WebAssembly.Module,
  importedMemory: WebAssembly.Memory | undefined,
): void {
  const exports = WebAssembly.Module.exports(module)
  const hasMemory = exports.some(
    (entry) => entry.name === WASM_MEMORY_NAME && entry.kind === WasmJsKind.Memory,
  )
  if (!hasMemory && !importedMemory) throw new ExecutableFormatError("guest has no memory")
  const hasStart = exports.some((entry) => entry.name === "_start" && entry.kind === "function")
  if (!hasStart) throw new ExecutableFormatError("guest has no _start entry point")
}

export type GroupAttachment = Pick<GroupMember, "namespaces" | "dispose"> & {
  readonly memory?: WebAssembly.Memory
  readonly watchReady?: GroupMember["watchReady"]
  bindings(module: WebAssembly.Module): ReturnType<GroupMember["bindings"]> | undefined
}

export const noGroup: GroupAttachment = {
  namespaces: {},
  bindings: () => undefined,
  dispose() {},
}

/** A threaded process's image: its module imports the process's one shared memory. */
function sharedMemoryAttachment(memory: WebAssembly.Memory): GroupAttachment {
  return {
    namespaces: {},
    memory,
    bindings: () => ({ env: { memory }, "GOT.mem": {} }),
    dispose() {},
  }
}

export async function attachGroupMember(
  req: RuntimeWorkerRequest,
  hooks: Pick<GroupMemberHooks, "checkActive" | "checkFatal" | "onWaitEnter" | "onWaitExit">,
  signal: AbortSignal,
  runtime: typeof import("../../proc/worker-client.js") | null,
): Promise<GroupAttachment> {
  if (req.sharedMemory && req.memoryGroup)
    throw new ExecutableFormatError("a threaded image joins no memory group")
  if (req.sharedMemory) return sharedMemoryAttachment(req.sharedMemory)
  if (!req.memoryGroup) return noGroup
  if (!("linkPlan" in req))
    throw new ExecutableFormatError("memory group members load through waffle/link plans")
  const { createGroupMember, holdMemberLifetime } = await import("../../group/member.js")
  try {
    await holdMemberLifetime(req.memoryGroup, signal)
  } catch (error) {
    hooks.checkFatal?.()
    throw error
  }
  const transport = req.runtimeProcess
  return createGroupMember(req.memoryGroup, {
    ...hooks,
    wake: transport && runtime ? () => runtime.wakeWorkerProcess(transport) : undefined,
  })
}

export function instantiateGuestModule<R extends RuntimeWorkerRequest>(
  module: WebAssembly.Module,
  instanceImports: WebAssembly.Imports,
  executor: WorkerExecutor<R>,
  bindingsContext: WorkerBindingsContext<R>,
  groupMemory: WebAssembly.Memory | undefined,
  bindMemory: (memory: WebAssembly.Memory) => void,
  enterGuest: () => void,
  startupCancelled: Promise<void>,
  checkFatal: () => void,
): Promise<WebAssembly.Instance> | WebAssembly.Instance {
  if (!executor.instantiate) {
    validateDirectModuleExports(module, groupMemory)
    return new WebAssembly.Instance(module, instanceImports)
  }
  return Promise.race([
    executor.instantiate(instanceImports, { ...bindingsContext, bindMemory, enterGuest }),
    startupCancelled.then(() => {
      checkFatal()
      throw new Error("startup cancelled")
    }),
  ])
}

export function writeWorkerFile(
  fs: FilesystemClient,
  resource: { readonly handle: number; readonly append: boolean },
  data: Uint8Array,
  immediate: boolean,
): number {
  let isAppend = resource.append
  try {
    const liveFlags = fs.getFileFlags(resource.handle)
    if (liveFlags !== undefined) isAppend = (liveFlags & 1) !== 0
  } catch (error) {
    return -fsErrno(error)
  }
  if (!isAppend)
    return immediate ? fs.tryWrite(resource.handle, [data]) : fs.write(resource.handle, [data])
  const result = immediate
    ? fs.tryAppend(resource.handle, [data])
    : fs.append(resource.handle, [data])
  return typeof result === "number" ? result : result.written
}

/** A group member's PIE image imports its memory instead of exporting one. */
export function entryMemory(
  instance: WebAssembly.Instance,
  imported: WebAssembly.Memory | undefined,
): WebAssembly.Memory {
  const memory = instance.exports.memory
  if (memory instanceof WebAssembly.Memory) return memory
  if (imported) return imported
  throw new ExecutableFormatError("guest has no memory")
}
