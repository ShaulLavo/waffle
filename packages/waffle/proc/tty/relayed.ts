import { markUnmappableEndpoint } from "../../core/descriptor-adopt.js"
import type { DescriptorTable, Stream } from "../../core/descriptors.js"
import type { AdoptedSlot } from "../../core/filesystem.js"
import { SlotKind } from "../../core/slot-kind.js"
import { ProcessError } from "../../core/control/errors.ts"
import { isInstance } from "../intrinsics.ts"
import type { DecodedTtyEndpoint, OwnerTtyTransport, TtyEndpoint } from "./endpoint.js"

/** What adopting a terminal needs of a lane's owner transport. */
type RelayedTerminalTransport = Pick<OwnerTtyTransport, "describe" | "wrapEndpoint">

/**
 * Install the terminal materializer of a lane that adopts its process's descriptors from another
 * realm (a thread): an adopted terminal slot whose hold the kernel keeps for the process is served
 * through this lane's own owner request area (`tty`), as a view that holds nothing itself. The
 * owner checks the process holds the endpoint before it describes it.
 */
export function installRelayedTerminals(
  table: DescriptorTable,
  tty: RelayedTerminalTransport | (() => RelayedTerminalTransport),
): void {
  table.setSlotMaterializer(SlotKind.TTY, (slot) => {
    if (!slot.relay) return undefined
    return relayedTerminal(slot, typeof tty === "function" ? tty() : tty)
  })
}

function relayedTerminal(slot: AdoptedSlot, tty: RelayedTerminalTransport): Stream | undefined {
  let info: DecodedTtyEndpoint
  try {
    info = tty.describe(slot.endpointId)
  } catch (error) {
    // The process no longer holds the endpoint: the slot stays an unmappable one.
    if (isInstance(error, ProcessError)) return undefined
    throw error
  }
  // Opened through `/dev/tty` in another lane, it names that device here too.
  const described = slot.viaCtty ? { ...info, viaCtty: true } : info
  return endpoint(tty.wrapEndpoint(described, 0).relayedView())
}

/**
 * Its fdflags are this lane's own, as a relayed pipe end's are, and exec and spawn cannot carry it
 * yet: only the owner reaches the endpoint by the process's hold.
 */
function endpoint(view: TtyEndpoint): TtyEndpoint {
  return markUnmappableEndpoint(view)
}
