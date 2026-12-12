import {
  moduleMemoryDeclarations,
  threadModuleDeclaration,
  type ThreadModuleDeclaration,
} from "../../memory/declarations.js"
import type { GroupMemoryShape } from "../../memory/charges.js"
import {
  GroupPlan,
  type ProcessGuestPlan,
  type ProcessPlan,
  type Ticket,
} from "../../memory/reservations.js"
import type { WorkerLaunchOptions } from "./contracts.js"
import type { SharedGuestImages } from "./image-records.js"
import type { WorkerProcessTransport } from "../../proc/worker-client.js"
import { retainGraphicsControls } from "./graphics-launch.js"
import {
  allocateImageControlBuffers,
  type ImageControlBuffers,
  type ThreadParkManager,
} from "./threads/park.js"
import {
  abandonSharedGuest,
  createSharedGuest,
  type SharedMemoryHost,
} from "./threads/shared-memory.js"

interface WorkerPlanOptions extends Pick<
  WorkerLaunchOptions,
  "memoryGroup" | "memories" | "graphics"
> {
  readonly request: { readonly module: WebAssembly.Module }
}

interface WorkerAdmission {
  readonly ticket: Ticket
  readonly buffers: ImageControlBuffers
  readonly sharedGuest: SharedGuestImages | undefined
}

/** A normal launch admits its image on demand. Exec can reserve the same plan before commit. */
export class WorkerAdmissions {
  private readonly reserved = new WeakMap<WorkerProcessTransport, WorkerAdmission>()

  constructor(
    private readonly host: SharedMemoryHost,
    private readonly parks: ThreadParkManager,
    private readonly groupShape: () => GroupMemoryShape,
  ) {}

  reserve(
    transport: WorkerProcessTransport,
    executable: string,
    laneId: number,
    module: WebAssembly.Module,
  ) {
    const admission = this.admit(
      transport,
      executable,
      laneId,
      { request: { module } },
      threadModuleDeclaration(module),
    )
    this.reserved.set(transport, admission)
    return () => {
      if (!this.reserved.delete(transport)) return
      admission.ticket.abort()
      if (!admission.sharedGuest) return
      abandonSharedGuest(this.host, admission.sharedGuest)
      return admission.sharedGuest.retiring
    }
  }

  forLaunch(
    transport: WorkerProcessTransport,
    executable: string,
    laneId: number,
    options: WorkerLaunchOptions,
    threaded: ThreadModuleDeclaration | undefined,
  ): WorkerAdmission {
    return (
      this.reserved.get(transport) ?? this.admit(transport, executable, laneId, options, threaded)
    )
  }

  /** Rollback owns the ticket until the launcher registers the child for cleanup. */
  claim(transport: WorkerProcessTransport): void {
    this.reserved.delete(transport)
  }

  private admit(
    transport: WorkerProcessTransport,
    executable: string,
    laneId: number,
    options: WorkerPlanOptions,
    threaded: ThreadModuleDeclaration | undefined,
  ): WorkerAdmission {
    const sharedGuest = threaded && createSharedGuest(this.host, transport, threaded)
    let ticket: Ticket | undefined
    try {
      ticket = this.host.reservations.admit(
        workerPlan(transport.pid, executable, options, this.groupShape, sharedGuest),
      )
      if (options.graphics) retainGraphicsControls(ticket, options.graphics)
      const buffers = allocateImageControlBuffers(this.parks, laneId, transport.pid)
      return { ticket, sharedGuest, buffers }
    } catch (error) {
      ticket?.abort()
      if (sharedGuest) abandonSharedGuest(this.host, sharedGuest)
      throw error
    }
  }
}

/**
 * The reservation plan for one Worker image: its guest memory (its process's shared backing alias
 * when threaded), its memory group, a connection and controls. `groupShape` sizes a new group.
 */
function workerPlan(
  pid: number,
  executable: string,
  options: WorkerPlanOptions,
  groupShape: () => GroupMemoryShape,
  shared?: SharedGuestImages,
): ProcessPlan {
  const guest: ProcessGuestPlan = shared
    ? { kind: "shared-alias", alias: shared.alias, owner: shared.backing.owner }
    : workerGuestPlan(options)
  return {
    pid,
    executable,
    guest,
    group: workerGroupPlan(options, groupShape),
    connection: true,
    controls: true,
  }
}

function workerGuestPlan(options: WorkerPlanOptions): ProcessGuestPlan {
  const memories = moduleMemoryDeclarations(options.request.module)
  if (options.memoryGroup) return { kind: "declared", memories: options.memories ?? [] }
  if (memories) return { kind: "declared", memories: memories.concat(options.memories ?? []) }
  return { kind: "undeclared" }
}

function workerGroupPlan(
  options: WorkerPlanOptions,
  groupShape: () => GroupMemoryShape,
): ProcessPlan["group"] {
  if (options.memoryGroup !== "new") return options.memoryGroup ? GroupPlan.JOIN : GroupPlan.NONE
  return { create: groupShape() }
}
