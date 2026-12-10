import type { ImageOwnerOptions, WorkerProcessOwner } from "../../proc/worker-client.js";
import { SignalClaim } from "../../proc/signals.js";

/** A main image's owner options: its owner channel with the main image's claim, or neither. */
export function mainImageOwner(processOwner: WorkerProcessOwner | undefined): ImageOwnerOptions {
  return processOwner ? { processOwner, signalClaim: SignalClaim.MAIN } : {};
}
