import { ProcessError, ProcessErrno } from "../core/control/errors.js";
import { objectFreeze } from "../proc/intrinsics/core.js";
import type { ReservedBytes } from "./platform.js";

/** The `kind` of each shared-memory admission refusal; the public union spells the same words. */
export const SharedMemoryRefusalKind = objectFreeze({
  BUDGET: "budget",
  CONFIGURATION: "configuration",
  PLATFORM: "platform",
  UNCOUNTED_PLATFORM: "uncounted-platform",
} as const);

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
  readonly refusal: SharedMemoryRefusal;
  // An explicit field, not a parameter property: repository tools load this module under Node's
  // type stripping (tools/runtime-source.ts).
  constructor(refusal: SharedMemoryRefusal) {
    super(ProcessErrno.NOMEM, describeRefusal(refusal));
    this.name = "SharedMemoryAdmissionError";
    this.refusal = refusal;
  }
}
function describeRefusal(refusal: SharedMemoryRefusal): string {
  if (refusal.kind === SharedMemoryRefusalKind.CONFIGURATION)
    return `Shared memory admission requires ${refusal.configuration}`;
  if (
    refusal.kind === SharedMemoryRefusalKind.PLATFORM ||
    refusal.kind === SharedMemoryRefusalKind.UNCOUNTED_PLATFORM
  )
    return `Shared memory platform refused ${refusal.label}: ${refusal.cause.message}`;
  return `Shared memory budget refused ${refusal.requested} bytes: ${refusal.available} available of ${refusal.budget}; ${refusal.awaitingRelease} awaiting release`;
}
