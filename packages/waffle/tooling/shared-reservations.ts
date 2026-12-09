import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * Files allowed to construct shared memory natively, each with why. Only a genuine fixed or
 * standalone native fallback belongs here: runtime paths allocate through the ledger.
 */
const boundaries: Readonly<Record<string, string>> = {
  "memory/reservations.ts": "Page-wide charge-before-construction authority.",
  "memory/allocator.ts":
    "Import-inert realm router; live runtimes install their captured, charged allocator. The captured native fallback is only for standalone core embeddings.",
  "memory/control.ts":
    "Captured guest control allocator claims a finite grant before construction.",
  "proc/intrinsics/host.ts":
    "Captured native primitive; runtime callers must supply an allocation authority.",
  "proc/pipe/control.ts":
    "Pipe backing is charged by the owning realm. Standalone pipes and registries use these native fallbacks.",
  "proc/owner/lane.ts":
    "The page charges every image's request area through its allocator. Standalone areas use these native fallbacks.",
  "group/state.ts":
    "Runtime groups use GroupMemorySource; standalone low-level tests retain the growable-memory constructor.",
  "vfs/transport/supervisor.ts":
    "LaneSupervisor.admitLane's fixed 68 KiB lane, bounded by maxLanes; only transport tests call it.",
  "vfs/runtime-bridge.ts":
    "Standalone native fallback for identities minted without backings; the page runtime passes its ledger.",
};
const roots = ["memory", "core", "vfs", "proc", "browser", "group", "link", "interrupt", "runtime"];
const nativeConstruction =
  /\bnew\s+(?:SharedArrayBuffer|SharedArrayBufferConstructor|NativeSharedArrayBuffer|WebAssembly\.Memory)\s*\(|\bcreateGrowableSharedArrayBuffer\s*\(|\bReflect\.construct\s*\(\s*SharedArrayBuffer/;
/** The guard's failure, naming what to do instead. Shared with the quality probes. */
export function unaccountedSharedMessage(files: readonly string[]): string {
  return [
    `Shared memory constructed outside the page ledger in ${files.join(", ")}.`,
    "Every SharedArrayBuffer and shared WebAssembly.Memory the runtime creates is charged to the",
    "ledger in memory/reservations.ts. Allocate it through one of these instead:",
    "- allocateSharedControl(bytes) from memory/allocator.ts, for a fixed buffer in a realm that",
    "  installed an allocator: the page runtime, a guest Worker or the thread service.",
    "- RuntimeReservations.buffer(label, shape) on the page, attached to the Workers that map it,",
    "  for backing that crosses Workers or grows. release(label, buffer) returns it once nothing",
    "  can reach it.",
    "Do not pack new state into an existing buffer's layout to avoid allocating.",
    "Add the file to the approved list in tooling/shared-reservations.ts only for a genuine fixed",
    "or standalone native fallback, with a one-line reason.",
  ].join("\n");
}
export function unaccountedSharedConstruction(path: string, source: string): boolean {
  return !boundaries[path] && nativeConstruction.test(source);
}
/** Approved files that no longer construct shared memory natively, so their entry can go. */
export function staleSharedApprovals(root: string): string[] {
  return Object.keys(boundaries).filter(
    (path) => !nativeConstruction.test(readFileSync(join(root, path), "utf8")),
  );
}
export function sharedReservationFindings(root: string): string[] {
  const findings: string[] = [];
  function visit(directory: string): void {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(path);
        continue;
      }
      if (!entry.name.endsWith(".ts")) continue;
      const key = relative(root, path).replaceAll("\\", "/");
      if (unaccountedSharedConstruction(key, readFileSync(path, "utf8"))) findings.push(key);
    }
  }
  for (const directory of roots) visit(join(root, directory));
  return findings;
}
if (import.meta.main) {
  const findings = sharedReservationFindings(join(import.meta.dir, ".."));
  if (findings.length) throw new Error(unaccountedSharedMessage(findings));
}
