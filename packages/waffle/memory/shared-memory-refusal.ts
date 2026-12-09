import { ProcessError, ProcessErrno } from "../core/control/errors.js";
import type { ReservedBytes } from "./platform.js";

export type SharedMemoryRefusal =
  | {
      readonly kind: "budget";
      readonly requested: ReservedBytes;
      readonly available: ReservedBytes;
      readonly budget: ReservedBytes;
      readonly awaitingRelease: ReservedBytes;
    }
  | {
      readonly kind: "configuration";
      readonly configuration: "undeclared-module-memory" | "memory64-module";
    }
  | { readonly kind: "platform"; readonly label: string; readonly cause: RangeError }
  | {
      readonly kind: "uncounted-platform";
      readonly label: string;
      readonly requestedBytes: ReservedBytes;
      readonly cause: RangeError;
    };
export class SharedMemoryAdmissionError extends ProcessError {
  readonly code = "ENOMEM";
  constructor(readonly refusal: SharedMemoryRefusal) {
    super(ProcessErrno.NOMEM, describeRefusal(refusal));
    this.name = "SharedMemoryAdmissionError";
  }
}
function describeRefusal(refusal: SharedMemoryRefusal): string {
  if (refusal.kind === "configuration")
    return `Shared memory admission requires ${refusal.configuration}`;
  if (refusal.kind === "platform" || refusal.kind === "uncounted-platform")
    return `Shared memory platform refused ${refusal.label}: ${refusal.cause.message}`;
  return `Shared memory budget refused ${refusal.requested} bytes: ${refusal.available} available of ${refusal.budget}; ${refusal.awaitingRelease} awaiting release`;
}
