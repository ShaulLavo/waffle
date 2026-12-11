import { pages } from "./platform.js"
import { GroupPlan, type RuntimeReservations } from "./reservations.js"

/** Linker limit and page reservation for a private tool instance. */
export const WAFFLIFY_MAXIMUM_PAGES = 4096

export type WafflifyReservations = Pick<RuntimeReservations, "admit">
const NO_PROCESS = 0

/** The driver owns a private instance for one synchronous call. No backing escapes the call. */
export function withWafflifyMemory<T>(reservations: WafflifyReservations, run: () => T): T {
  const ticket = reservations.admit({
    pid: NO_PROCESS,
    executable: "wafflify.wasm",
    group: GroupPlan.NONE,
    controls: false,
    connection: false,
    guest: {
      kind: "declared",
      memories: [
        { kind: "private", origin: "defined", maximumPages: pages(WAFFLIFY_MAXIMUM_PAGES) },
      ],
    },
  })
  const active = ticket.launched()
  try {
    return run()
  } finally {
    active.stopped()
  }
}
