import {
  OWNER_DOORBELL_BYTES,
  OwnerLaneView,
  OwnerRequestLane,
  allocateOwnerRequestArea,
} from "../../proc/owner/lane.js"
import { LaneKernel } from "../../proc/owner/kernel-lane.js"
import { directoryState } from "../../proc/directory.js"
import { ProcessIdentityAllocator } from "../../proc/identity.js"
import { OwnerPipeDirectory } from "../../proc/owner/pipe-directory.js"
import { ProcessOwnerService, type OwnerPageMessage } from "../../proc/owner/service.js"
import type { OwnerImage } from "../../proc/owner/spawn.js"
import { createSpawnStartReceiptStore } from "../../proc/owner/sigchld.js"
import { createLogicalStopStore } from "../../proc/owner/stop.js"
import { PipePublicationRegistry } from "../../proc/pipe/registry.js"
import type { ExecutableRegistry } from "../../proc/registry.js"
import { ProcessSupervisor } from "../../proc/supervisor.js"
import { ProcessTable } from "../../proc/table.js"
import { TtyController } from "../../proc/tty/controller.js"
import { allocateTtyTable } from "../../proc/tty/table.js"
import type { ProcessContext, ProcessHandle } from "../../proc/types.js"
import { WorkerProcessBroker } from "../../proc/worker-broker.js"
import {
  createWorkerProcessTransport,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js"
import { VfsEngine } from "../../vfs/engine.js"
import { FsContextTable, PinWordRegistry, slotTableByteLength } from "../../vfs/kernel/index.js"
import { TmpfsDriver } from "../../vfs/tmpfs.js"
import { LaneSupervisor, VfsGuestClient, VfsKernelDispatcher } from "../../vfs/transport/index.js"
import { LANE_TOTAL_BYTES, WORD_OWNER_EPOCH } from "../../vfs/transport/lane-layout.js"
import type { CallerContext } from "../../vfs/types.js"
import { SpawnHost } from "../../vfs/worker/spawn-host.js"

export function packAdmission(intent: bigint, reserved: bigint, active: bigint): bigint {
  return (intent << 32n) | (reserved << 16n) | active
}

export function admissionWordView(directory: SharedArrayBuffer): BigInt64Array {
  return new BigInt64Array(directory, 16, 1)
}

export function readAdmission(directory: SharedArrayBuffer) {
  const word = Atomics.load(admissionWordView(directory), 0)
  return {
    word,
    intent: (word >> 32n) & 0x7fffffffn,
    reserved: (word >> 16n) & 0xffffn,
    active: word & 0xffffn,
  }
}

export function makeS2a2OwnerEnv(
  options: {
    readonly transport?: WorkerProcessTransport
    readonly capacity?: number
    readonly pidStart?: number
    readonly jobStart?: number
    readonly contextKey?: number
    readonly vfsLaneId?: number
    readonly commandTransfer?: SharedArrayBuffer
  } = {},
) {
  const root: WorkerProcessTransport =
    options.transport ??
    createWorkerProcessTransport({
      capacity: options.capacity ?? 8,
    })
  const identities = new ProcessIdentityAllocator(root.identity)
  if (options.pidStart !== undefined) identities.observePid(options.pidStart)
  if (options.jobStart !== undefined) identities.observeJob(options.jobStart)
  const pipes = new PipePublicationRegistry()
  pipes.registerProcess(root.pid)
  const pipeDirectory = new OwnerPipeDirectory()
  const ttyTable = allocateTtyTable()
  const ttys = new TtyController(ttyTable, {
    signalGroup() {},
    signalSessionLeader() {},
    hasLiveGroupInSession: () => false,
    isSigttouIgnoredOrBlocked: () => false,
    allocateTransferId: () => 1,
    resolveCaller: () => undefined,
  })
  const area = allocateOwnerRequestArea()
  const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES)
  const guestLane = new OwnerRequestLane(area, doorbell)
  const vfsAllocator = new SharedArrayBuffer(8)
  Atomics.store(new Int32Array(vfsAllocator), 1, 100)
  const contextKey = options.contextKey ?? 1
  const image: OwnerImage = {
    key: 1,
    holder: 1,
    root: {
      key: 1,
      directory: root.directory,
      identity: root.identity,
      identities,
      pipes,
      pipeRegistry: pipes.handle(),
      pipeDirectory,
      vfsAllocator,
      ttyTable,
      ttys,
      jobControl: createLogicalStopStore(),
      spawnStartReceipts: createSpawnStartReceiptStore(),
    },
    handle: { directory: root.directory, slot: root.slot, pid: root.pid },
    generation: 1,
    contextKey,
    ...(options.vfsLaneId !== undefined ? { vfsLaneId: options.vfsLaneId } : {}),
    caller: { contextKey: contextKey, uid: 0, gid: 0, umask: 0o022 },
    ...(options.commandTransfer ? { commandTransfer: options.commandTransfer } : {}),
    lane: new OwnerLaneView(area),
    retired: false,
  }
  return { root, identities, pipes, pipeDirectory, ttys, area, doorbell, guestLane, image }
}

export function createS2a2BrokerAndSupervisor(
  root: WorkerProcessTransport,
  registry: ExecutableRegistry,
  launch: (context: ProcessContext) => ProcessHandle | Promise<ProcessHandle>,
) {
  const table = new ProcessTable()
  const supervisor = new ProcessSupervisor({ table, registry, launch })
  const broker = new WorkerProcessBroker({
    supervisor: async () => supervisor,
    codec: {
      export: () => {
        throw new Error("unused")
      },
      import: () => {
        throw new Error("unused")
      },
      discard: () => {},
    },
  })
  broker.adoptRoot(root)
  const rootState = directoryState(root)
  supervisor.createRoot({
    pid: root.pid,
    job: rootState.job,
    cwd: "/",
    outcome: rootState.signals.outcome,
    interrupt: rootState.signals.interrupt,
    requestedSignal: rootState.signals.requestedSignal,
    signalState: rootState.signals.signalState,
    observation: root,
  })
  return { table, supervisor, broker }
}

export function mountS2a2OwnerService(
  env: ReturnType<typeof makeS2a2OwnerEnv>,
  options: {
    readonly kernel?: { readonly sab: SharedArrayBuffer; readonly ownerEpoch: number }
    readonly vfsLaneId?: number
    readonly target?: { readonly slot: number; readonly pid: number }
    readonly includeTtyTable?: boolean
    readonly parkLane?: SharedArrayBuffer
  } = {},
) {
  const messages: OwnerPageMessage[] = []
  const service = new ProcessOwnerService({ postMessage: (msg) => messages.push(msg) })
  service.handle({ type: "doorbell", doorbell: env.doorbell })
  if (options.kernel) {
    service.handle({
      type: "kernel",
      lane: options.kernel.sab,
      epoch: options.kernel.ownerEpoch,
    })
  }
  service.handle({
    type: "root",
    key: 1,
    directory: env.root.directory,
    slot: env.root.slot,
    pid: env.root.pid,
    contextKey: 0,
    identity: env.root.identity,
    pipeRegistry: env.pipes.handle(),
    vfsAllocator: env.image.root.vfsAllocator,
    ...(options.includeTtyTable ? { ttyTable: env.image.root.ttyTable } : {}),
  })
  const target = options.target ?? env.root
  service.handle({
    type: "image",
    key: 2,
    root: 1,
    directory: env.root.directory,
    slot: target.slot,
    pid: target.pid,
    generation: 1,
    contextKey: 1,
    ...(options.vfsLaneId !== undefined ? { vfsLaneId: options.vfsLaneId } : {}),
    caller: { contextKey: 1, uid: 0, gid: 0, umask: 0o022 },
    ...(options.parkLane ? { parkLane: options.parkLane } : {}),
    lane: env.area.lane,
    body: env.area.body,
  })
  return { service, messages }
}

function makeLaneSab(ownerEpoch: number): SharedArrayBuffer {
  const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES)
  Atomics.store(new Int32Array(sab), WORD_OWNER_EPOCH, ownerEpoch)
  return sab
}

export async function createS2a2KernelEnv() {
  const pinRegistry = new PinWordRegistry()
  const supervisor = new LaneSupervisor({ ownerEpoch: 1 })
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver: new TmpfsDriver({ rootMode: 0o777 }) })
  const processTable = new FsContextTable(engine, { pinRegistry })
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, {
    useWaitAsyncDoorbell: true,
    pinRegistry,
    processTable,
  })
  const spawns = new SpawnHost({ processTable, dispatcher, supervisor })
  const tracked = {
    clients: [] as VfsGuestClient[],
    ports: [] as MessagePort[],
    kernels: [] as LaneKernel[],
    laneId: 10,
  }

  return {
    engine,
    pinRegistry,
    processTable,
    supervisor,
    dispatcher,
    spawns,
    attachGuest(caller: CallerContext, slotTable?: SharedArrayBuffer) {
      const laneId = tracked.laneId++
      const sab = makeLaneSab(supervisor.ownerEpoch)
      const st = slotTable ?? new SharedArrayBuffer(slotTableByteLength(64))
      const { port1, port2 } = new MessageChannel()
      tracked.ports.push(port1, port2)
      const registration = supervisor.registerExternalLane(laneId, sab)
      dispatcher.attachLane(registration.view, port1, { slotTable: st, caller })
      const client = new VfsGuestClient({
        slotTable: st,
        caller,
        ownerEpoch: supervisor.ownerEpoch,
        doorbellPort: port2,
        sab,
        laneId,
      })
      tracked.clients.push(client)
      return { laneId, sab, client, slotTable: st, slotCells: new Int32Array(st) }
    },
    async attachAuthority() {
      const laneId = tracked.laneId++
      const sab = makeLaneSab(supervisor.ownerEpoch)
      await spawns.handle({ id: 0, type: "attachAuthorityLane", laneId, sab }, 0)
      const kernel = new LaneKernel(sab, supervisor.ownerEpoch)
      tracked.kernels.push(kernel)
      return { laneId, sab, ownerEpoch: supervisor.ownerEpoch, kernel }
    },
    async dispose() {
      for (const lk of tracked.kernels) await lk.stopped()
      for (const c of tracked.clients) c.close()
      for (const p of tracked.ports) p.close()
      await dispatcher.close()
      supervisor.terminateOwner("test cleanup")
    },
  }
}

function uleb(value: number): number[] {
  const out: number[] = []
  let v = value >>> 0
  do {
    let byte = v & 0x7f
    v >>>= 7
    if (v !== 0) byte |= 0x80
    out.push(byte)
  } while (v !== 0)
  return out
}

function wasmSection(id: number, body: number[]): number[] {
  return [id, ...uleb(body.length), ...body]
}

function wasmStr(text: string): number[] {
  const bytes = Array.from(new TextEncoder().encode(text))
  return [...uleb(bytes.length), ...bytes]
}

export type WasmFixtureKind =
  | "valid"
  | "no-start"
  | "nonfunc-start"
  | "no-memory"
  | "wrong-memory"
  | "extra-import"

/** Build compact binary Wasm modules for static format & profile tests. */
export function buildWasmFixture(
  kind: WasmFixtureKind,
  extra?: { readonly module: string; readonly name: string },
): WebAssembly.Module {
  const magic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]
  const typeSection = wasmSection(1, [1, 0x60, 0, 0])
  const importSection =
    kind === "extra-import"
      ? wasmSection(2, [
          1,
          ...wasmStr(extra?.module ?? "custom_ns"),
          ...wasmStr(extra?.name ?? "hook"),
          0x00,
          0,
        ])
      : []
  const hasStartFunc = kind !== "no-start" && kind !== "nonfunc-start"
  const funcSection = hasStartFunc ? wasmSection(3, [1, 0]) : []
  const hasMemory = kind !== "no-memory" && kind !== "wrong-memory"
  const memSection = hasMemory ? wasmSection(5, [1, 0x00, 1]) : []
  const hasGlobal = kind === "nonfunc-start" || kind === "wrong-memory"
  const globalSection = hasGlobal ? wasmSection(6, [1, 0x7f, 0x00, 0x41, 0x00, 0x0b]) : []
  const exportsList: number[][] = []
  const startFuncIndex = kind === "extra-import" ? 1 : 0
  if (hasStartFunc) exportsList.push([...wasmStr("_start"), 0x00, startFuncIndex])
  if (kind === "nonfunc-start") exportsList.push([...wasmStr("_start"), 0x03, 0])
  if (hasMemory) exportsList.push([...wasmStr("memory"), 0x02, 0])
  if (kind === "wrong-memory") exportsList.push([...wasmStr("memory"), 0x03, 0])
  const exportSection = wasmSection(7, [exportsList.length, ...exportsList.flat()])
  const codeSection = hasStartFunc ? wasmSection(10, [1, 2, 0, 0x0b]) : []
  return new WebAssembly.Module(
    new Uint8Array([
      ...magic,
      ...typeSection,
      ...importSection,
      ...funcSection,
      ...memSection,
      ...globalSection,
      ...exportSection,
      ...codeSection,
    ]),
  )
}

/** Build a Wasm module declaring function imports `(module, name)` so `wasi.imports(mod)` links them. */
export function buildImportProbeModule(
  imports: readonly (readonly [string, string])[],
): WebAssembly.Module {
  const magic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]
  const typeSection = wasmSection(1, [1, 0x60, 0, 0])
  const importEntries = imports.flatMap(([mod, name]) => [
    ...wasmStr(mod),
    ...wasmStr(name),
    0x00,
    0,
  ])
  const importSection = wasmSection(2, [...uleb(imports.length), ...importEntries])
  return new WebAssembly.Module(new Uint8Array([...magic, ...typeSection, ...importSection]))
}
