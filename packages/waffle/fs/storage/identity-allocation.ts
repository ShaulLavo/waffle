import { objectDefineProperty } from "../../proc/intrinsics/core.js";

/** Ordinals count attempts in this module instance, not live roots or native memory. An identity
 * constructs no data segment, so construction has only a root stage and an identity stage. */
export interface FilesystemIdentityAllocation {
  identityOrdinal: number;
  rootOrdinal: number | null;
  kind: "independent" | "inherited" | "provided";
  stage: "root" | "identity";
  rootComplete: boolean;
}
let identities = 0;
let roots = 0;
export function beginIdentityAllocation(
  inherited: boolean,
  provided: boolean,
): FilesystemIdentityAllocation {
  let kind: FilesystemIdentityAllocation["kind"] = "independent";
  if (inherited) kind = "inherited";
  else if (provided) kind = "provided";
  return {
    identityOrdinal: ++identities,
    rootOrdinal: kind === "independent" ? ++roots : null,
    kind,
    stage: "root",
    rootComplete: false,
  };
}
export function recordIdentityAllocationFailure(
  error: unknown,
  allocation: FilesystemIdentityAllocation,
): void {
  if (error === null || (typeof error !== "object" && typeof error !== "function")) return;
  try {
    const descriptor = {
      __proto__: null,
      value: { ...allocation },
      configurable: true,
    };
    objectDefineProperty(error, "filesystemAllocation", descriptor);
  } catch {
    // A frozen or otherwise unannotatable thrown value must still escape unchanged.
  }
}
