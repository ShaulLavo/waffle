// A supervisor fed by the in-process process owner, for supervisor tests. Children reach the
// table the way production admits them: the owner commits the directory row and the page adopts
// it with `reserveAdmittedSpawn`.
import { DescriptorTable } from "../../core/descriptors.js"
import { ProcessIdentityAllocator } from "../../proc/identity.js"
import { publishHostSpawn } from "../../proc/owner/host-spawn.js"
import { SignalClaim } from "../../proc/signals.js"
import { ProcessSupervisor } from "../../proc/supervisor.js"
import type { SupervisorOptions } from "../../proc/supervisor/helpers.js"
import { ProcessTable } from "../../proc/table.js"
import type { SpawnRequest } from "../../proc/types.js"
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

/** `options.table` is replaced: the owners and the table share one identity space. */
export function ownedSupervisor(
  options: Omit<SupervisorOptions, "table">,
  capacity = 64,
): OwnedSupervisor {
  const identities = new ProcessIdentityAllocator()
  const supervisor = new ProcessSupervisor({ ...options, table: new ProcessTable(identities) })
  const broker = new WorkerProcessBroker({ supervisor: async () => supervisor, codec: unusedCodec })
  const disposers: (() => void)[] = []
  let disposed = false
  function addRoot(): OwnedRoot {
    const rootTransport = createWorkerProcessTransport({ identity: identities.buffer, capacity })
    const rootState = workerProcessState(rootTransport)
    supervisor.createRoot({
      pid: rootTransport.pid,
      job: rootState.job,
      observation: rootTransport,
      ...rootState.signals,
    })
    broker.adoptRoot(rootTransport)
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
      const created = new WorkerProcessClient({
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
        publishHostSpawn(client(parentPid), parentPid, spec),
      async spawn(spec, parentPid = rootTransport.pid) {
        const pid = await publishHostSpawn(client(parentPid), parentPid, spec)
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
