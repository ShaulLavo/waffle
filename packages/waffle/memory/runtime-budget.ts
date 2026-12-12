import type { SharedMemoryPlatform } from "./platform.js"
import type { RuntimeReservations } from "./reservations.js"

// A later open changes page admission and every snapshot, but each handle keeps its declaration.
const budgets = new WeakMap<RuntimeReservations, number | null>()

export function withRuntimeBudget(
  platform: SharedMemoryPlatform,
  reservations: RuntimeReservations,
): RuntimeReservations {
  budgets.set(reservations, platform.kind === "bounded" ? platform.budgetBytes : null)
  return reservations
}

export function runtimeBudgetBytes(reservations: RuntimeReservations): number | null {
  const budget = budgets.get(reservations)
  // Only external reservation implementations need the snapshot. Null means unbounded.
  return budget === undefined ? reservations.snapshot().budgetBytes : budget
}
