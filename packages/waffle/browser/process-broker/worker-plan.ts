import type { ProcessContext } from "../../proc/types.js"
import { moduleMemoryDeclarations } from "../../memory/declarations.js"
import type { GroupMemoryShape } from "../../memory/charges.js"
import { GroupPlan, type ProcessGuestPlan, type ProcessPlan } from "../../memory/reservations.js"
import type { WorkerLaunchOptions } from "./contracts.js"
import type { SharedGuestImages } from "./image-records.js"

/**
 * The reservation plan for one Worker image: its guest memory (its process's shared backing alias
 * when threaded), its memory group, a connection and controls. `groupShape` sizes a new group.
 */
export function workerPlan(
  context: ProcessContext,
  options: WorkerLaunchOptions,
  groupShape: () => GroupMemoryShape,
  shared?: SharedGuestImages,
): ProcessPlan {
  const guest: ProcessGuestPlan = shared
    ? { kind: "shared-alias", alias: shared.alias, owner: shared.backing.owner }
    : workerGuestPlan(options)
  return {
    pid: context.pid,
    executable: context.request.executable,
    guest,
    group: workerGroupPlan(options, groupShape),
    connection: true,
    controls: true,
  }
}

function workerGuestPlan(options: WorkerLaunchOptions): ProcessGuestPlan {
  const memories = moduleMemoryDeclarations(options.request.module)
  if (options.memoryGroup) return { kind: "declared", memories: options.memories ?? [] }
  if (memories) return { kind: "declared", memories: memories.concat(options.memories ?? []) }
  return { kind: "undeclared" }
}

function workerGroupPlan(
  options: WorkerLaunchOptions,
  groupShape: () => GroupMemoryShape,
): ProcessPlan["group"] {
  if (options.memoryGroup !== "new") return options.memoryGroup ? GroupPlan.JOIN : GroupPlan.NONE
  return { create: groupShape() }
}
