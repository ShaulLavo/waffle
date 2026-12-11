// A supervisor fed by the in-process process owner, for supervisor tests. Children reach the
// table the way production admits them: the owner commits the directory row and the page adopts
// it with `reserveAdmittedSpawn`.
import { DescriptorTable } from "../../core/descriptors.js"
import { controlLoad } from "../../proc/control.js"
import { directoryJobIdentity, type DirectoryHandle } from "../../proc/directory.js"
import { ProcessIdentityAllocator } from "../../proc/identity.js"
import { publishHostSpawn } from "../../proc/owner/host-spawn.js"
import { SignalClaim } from "../../proc/signals.js"
import { ProcessSupervisor } from "../../proc/supervisor.js"
import type { SupervisorOptions } from "../../proc/supervisor/helpers.js"
import { SpawnFinalizer } from "../../proc/supervisor/spawn-finalizer.js"
import { ProcessTable } from "../../proc/table.js"
import type { AdmittedSpawnReservation, SpawnRequest } from "../../proc/types.js"
import { WorkerProcessBroker } from "../../proc/worker-broker.js"
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  workerProcessState,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js"
import { createOwnerHarness, type OwnerHarness } from "../owner-harness.js"

const unusedCodec = {
  export(): never {
    throw new Error("unused export")
  },
  import(): never {
    throw new Error("unused import")
  },
  discard() {},
}

/** One directory root, its process owner and the spawns made under it. */
interface OwnedRoot {
  readonly root: number
  readonly owner: OwnerHarness
  /** Spawn through the owner as `parentPid` and wait until the page admitted the child. */
  spawn(spec: SpawnRequest, parentPid?: number): Promise<number>
  /**
   * Spawn through the owner as `parentPid` and return once the owner committed the child. With
   * `owner.hold()` the page admits it only at `owner.deliver()`.
   */
  publish(spec: SpawnRequest, parentPid?: number): Promise<number>
  transport(pid: number): WorkerProcessTransport
}

export interface OwnedSupervisor extends OwnedRoot {
  readonly supervisor: ProcessSupervisor
  /** Another directory root in the same table, with its own process owner. */
  addRoot(): OwnedRoot
  /** Idempotent, so a test's cleanup list can hold it beside an explicit call. */
  dispose(): void
}

/**
 * The process modules the supervisor, broker and clients come from. A test on an isolated
 * process graph passes that graph's modules, so every outcome operation goes through its seams.
 */
export interface ProcessRealm {
  readonly ProcessSupervisor: typeof ProcessSupervisor
  readonly ProcessTable: typeof ProcessTable
  readonly ProcessIdentityAllocator: typeof ProcessIdentityAllocator
  readonly WorkerProcessBroker: typeof WorkerProcessBroker
  readonly WorkerProcessClient: typeof WorkerProcessClient
  readonly createWorkerProcessTransport: typeof createWorkerProcessTransport
  readonly workerProcessState: typeof workerProcessState
  readonly publishHostSpawn: typeof publishHostSpawn
  readonly controlLoad: typeof controlLoad
  readonly directoryJobIdentity: typeof directoryJobIdentity
}
const mainRealm: ProcessRealm = {
  ProcessSupervisor,
  ProcessTable,
  ProcessIdentityAllocator,
  WorkerProcessBroker,
  WorkerProcessClient,
  createWorkerProcessTransport,
  workerProcessState,
  publishHostSpawn,
  controlLoad,
  directoryJobIdentity,
}

/** A directory root in the supervisor's table, adopted by the page broker. */
function adoptRoot(
  realm: ProcessRealm,
  supervisor: ProcessSupervisor,
  broker: WorkerProcessBroker,
  identities: ProcessIdentityAllocator,
  capacity: number,
): WorkerProcessTransport {
  const transport = realm.createWorkerProcessTransport({ identity: identities.buffer, capacity })
  const state = realm.workerProcessState(transport)
  supervisor.createRoot({
    pid: transport.pid,
    job: state.job,
    observation: transport,
    ...state.signals,
  })
  broker.adoptRoot(transport)
  return transport
}

/** The process modules of an isolated process graph (`tests/fixtures/isolated-process.ts`). */
export function isolatedRealm(isolated: { load<T>(name: string): T }): ProcessRealm {
  const clients = isolated.load<typeof import("../../proc/worker-client.js")>("worker-client")
  return {
    ProcessSupervisor:
      isolated.load<typeof import("../../proc/supervisor.js")>("supervisor").ProcessSupervisor,
    ProcessTable: isolated.load<typeof import("../../proc/table.js")>("table").ProcessTable,
    ProcessIdentityAllocator:
      isolated.load<typeof import("../../proc/identity.js")>("identity").ProcessIdentityAllocator,
    WorkerProcessBroker:
      isolated.load<typeof import("../../proc/worker-broker.js")>("worker-broker")
        .WorkerProcessBroker,
    WorkerProcessClient: clients.WorkerProcessClient,
    createWorkerProcessTransport: clients.createWorkerProcessTransport,
    workerProcessState: clients.workerProcessState,
    publishHostSpawn:
      isolated.load<typeof import("../../proc/owner/host-spawn.js")>("owner/host-spawn")
        .publishHostSpawn,
    controlLoad: isolated.load<typeof import("../../proc/control.js")>("control").controlLoad,
    directoryJobIdentity:
      isolated.load<typeof import("../../proc/directory.js")>("directory").directoryJobIdentity,
  }
}

/** `options.table` is replaced: the owners and the table share one identity space. */
export function ownedSupervisor(
  options: Omit<SupervisorOptions, "table">,
  capacity = 64,
  realm: ProcessRealm = mainRealm,
): OwnedSupervisor {
  const identities = new realm.ProcessIdentityAllocator()
  const supervisor = new realm.ProcessSupervisor({
    ...options,
    table: new realm.ProcessTable(identities),
  })
  const broker = new realm.WorkerProcessBroker({
    supervisor: async () => supervisor,
    codec: unusedCodec,
  })
  const disposers: (() => void)[] = []
  let disposed = false
  function addRoot(): OwnedRoot {
    const rootTransport = adoptRoot(realm, supervisor, broker, identities, capacity)
    const owner = createOwnerHarness({ broker, root: rootTransport })
    const clients = new Map<number, WorkerProcessClient>()
    const descriptors: DescriptorTable[] = []
    disposers.push(() => {
      for (const table of descriptors) table.dispose()
      owner.dispose()
    })
    const transport = (pid: number) =>
      pid === rootTransport.pid ? rootTransport : owner.transport(pid)
    const client = (pid: number): WorkerProcessClient => {
      const existing = clients.get(pid)
      if (existing) return existing
      const table = new DescriptorTable()
      descriptors.push(table)
      const created = new realm.WorkerProcessClient({
        signalClaim: SignalClaim.MAIN,
        transport: transport(pid),
        descriptors: table,
        codec: unusedCodec,
        postMessage: () => {},
        processOwner: owner.channel(transport(pid)),
      })
      clients.set(pid, created)
      return created
    }
    return {
      root: rootTransport.pid,
      owner,
      transport,
      publish: (spec, parentPid = rootTransport.pid) =>
        realm.publishHostSpawn(client(parentPid), parentPid, spec),
      async spawn(spec, parentPid = rootTransport.pid) {
        const pid = await realm.publishHostSpawn(client(parentPid), parentPid, spec)
        await owner.admitted(pid)
        return pid
      },
    }
  }
  return {
    ...addRoot(),
    supervisor,
    addRoot,
    dispose() {
      if (disposed) return
      disposed = true
      for (const dispose of disposers.splice(0)) dispose()
      broker.dispose()
      supervisor.dispose()
    },
  }
}

/**
 * A root guest served the way a Worker guest is: its client is the ABI's service, and its
 * blocking `spawn` waits on a process owner that runs on its own Worker thread. A spawn returns
 * once the owner committed the child; `owner.admitted(pid)` waits for the page.
 */
export interface ThreadedRoot {
  readonly supervisor: ProcessSupervisor
  readonly root: number
  readonly owner: OwnerHarness
  readonly client: WorkerProcessClient
  readonly descriptors: DescriptorTable
  /** Idempotent; throws the owner watchdog's record when a spawn hung. */
  dispose(): void
}

/** `options.table` is replaced, as in `ownedSupervisor`. */
export async function threadedOwnedSupervisor(
  options: Omit<SupervisorOptions, "table">,
  capacity = 64,
): Promise<ThreadedRoot> {
  const identities = new ProcessIdentityAllocator()
  const supervisor = new ProcessSupervisor({ ...options, table: new ProcessTable(identities) })
  const broker = new WorkerProcessBroker({ supervisor: async () => supervisor, codec: unusedCodec })
  const transport = adoptRoot(mainRealm, supervisor, broker, identities, capacity)
  const owner = createOwnerHarness({ broker, root: transport, thread: true })
  const descriptors = new DescriptorTable()
  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    try {
      descriptors.dispose()
      broker.dispose()
      supervisor.dispose()
    } finally {
      // Last, because it throws the watchdog record; it still terminates the owner Worker on failure.
      owner.dispose()
    }
  }
  try {
    const channel = await owner.ready()
    const client = new WorkerProcessClient({
      signalClaim: SignalClaim.MAIN,
      transport,
      descriptors,
      codec: unusedCodec,
      postMessage: () => {},
      processOwner: channel(transport),
    })
    return { supervisor, root: transport.pid, owner, client, descriptors, dispose }
  } catch (error) {
    dispose()
    throw error
  }
}

/**
 * Adopt a directory row a test reserved itself, with the values the page broker passes for an
 * owner's spawn: the row's identity, job, ancestry and signal cells, its shared job identity and
 * a finalizer. `reservation` overrides row values for refusal tests, and `realm` is the process
 * graph the supervisor and row come from.
 */
export function adoptDirectoryChild(
  supervisor: ProcessSupervisor,
  parentPid: number,
  request: SpawnRequest,
  transport: DirectoryHandle & AdmittedSpawnReservation["observation"],
  reservation: Partial<AdmittedSpawnReservation> = {},
  realm: ProcessRealm = mainRealm,
): number {
  const state = realm.workerProcessState(transport)
  const finalizer = new SpawnFinalizer({
    publishNativeReturn() {},
    settleStamp() {},
    untrack() {},
  })
  return supervisor.reserveAdmittedSpawn(
    parentPid,
    request,
    {
      pid: state.pid,
      processIdentity: state.processIdentity,
      observation: transport,
      job: state.job,
      controlParent: realm.controlLoad(state.controlParent),
      rootPid: state.rootPid,
      nativeReturn() {},
      ...state.signals,
      ...reservation,
    },
    realm.directoryJobIdentity(state),
    { finalizer, confirmDirect() {} },
  )
}
