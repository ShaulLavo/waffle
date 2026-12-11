import type { InterruptRewriteProfile } from "./rewriter-internal.js";
import type { FunctionRun } from "./functions.js";

/** Admission facts recorded only when opt-in symbol diagnostics are enabled. */
export interface AdmittedModuleDiagnostics {
  /** The bytes before processing: what a symbol sidecar was made from. */
  readonly sourceSha256: string;
  readonly admittedSha256: string;
  readonly profile: InterruptRewriteProfile;
  /** Where each admitted function came from, as source function indices. */
  readonly functions: readonly FunctionRun[];
  readonly nonce: string;
}

const moduleDiagnostics = new WeakMap<WebAssembly.Module, AdmittedModuleDiagnostics>();

export function recordAdmittedModuleDiagnostics(
  module: WebAssembly.Module,
  diagnostics: AdmittedModuleDiagnostics,
): void {
  moduleDiagnostics.set(module, Object.freeze({ ...diagnostics }));
}

/** Return recorded admission diagnostics for a module compiled with opt-in diagnostics enabled. */
export function admittedModuleDiagnostics(
  module: WebAssembly.Module,
): AdmittedModuleDiagnostics | undefined {
  return moduleDiagnostics.get(module);
}
