import { InterruptProfile, type InterruptRewriteProfile } from "../core/interrupt-profile.js";
import {
  admittedModuleDiagnostics,
  compileInterruptible as compileInterruptibleInternal,
  InterruptModuleCache,
  type InterruptCompileOptions,
} from "./loader-internal.js";

export { admittedModuleDiagnostics, InterruptModuleCache, type InterruptCompileOptions };

/** Called through the existing lazy loader import, not on the synchronous spawn path. */
export function compileInterruptible(
  bytes: Uint8Array,
  profile: InterruptRewriteProfile = InterruptProfile.Ordinary,
  options?: InterruptCompileOptions,
): Promise<WebAssembly.Module> {
  return compileInterruptibleInternal(bytes, profile, options);
}
