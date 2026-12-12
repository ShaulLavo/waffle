import type { SharedMemoryPlatform } from "./platform.js"
import type { RuntimeReservations } from "./reservations.js"

type Subscribe = (publish: (reservedBytes: number) => void) => () => void

// A later open changes page admission and every snapshot, but each handle keeps its declaration.
const budgets = new WeakMap<
  RuntimeReservations,
  { readonly bytes: number; readonly subscribe: Subscribe } | null
>()

export function withRuntimeBudget(
  platform: SharedMemoryPlatform,
  subscribe: Subscribe,
  reservations: RuntimeReservations,
): RuntimeReservations {
  budgets.set(
    reservations,
    platform.kind === "bounded" ? { bytes: platform.budgetBytes, subscribe } : null,
  )
  return reservations
}

export function runtimeBudgetBytes(reservations: RuntimeReservations): number | null {
  const budget = budgets.get(reservations)
  // Only external reservation implementations need the snapshot. Null means unbounded.
  return budget === undefined ? reservations.snapshot().budgetBytes : (budget?.bytes ?? null)
}

/** Only a bounded ledger-issued handle can start a filesystem subscription. */
export function reservationUpdates(reservations: RuntimeReservations): Subscribe | undefined {
  return budgets.get(reservations)?.subscribe
}
