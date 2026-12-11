import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { SeedEntry } from "./driver-conformance.js"

/** A scratch host directory for one case, and its removal. */
export interface HostScratch {
  readonly path: string
  remove(): void
}

export function makeHostScratch(prefix = "waffle-hostfs-"): HostScratch {
  const path = mkdtempSync(join(tmpdir(), prefix))
  return { path, remove: () => rmSync(path, { recursive: true, force: true }) }
}

/** `relative` below `base` as host path bytes, so raw byte names reach the host unchanged. */
function hostPath(base: string, relative: Uint8Array | string): Buffer {
  return Buffer.concat([Buffer.from(`${base}/`), Buffer.from(relative)])
}

/** Build `tree` below `base` on the host, as a writable driver's VFS would. */
export function seedHostTree(base: string, tree: readonly SeedEntry[]): void {
  for (const entry of tree) {
    const path = hostPath(base, entry.path)
    if (entry.kind === "directory") mkdirSync(path)
    if (entry.kind === "file") writeFileSync(path, entry.bytes)
    if (entry.kind === "symlink") symlinkSync(Buffer.from(entry.target), path)
  }
}
