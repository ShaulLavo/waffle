import { FilesystemError } from "../../core/filesystem.js";
import { normalize } from "../../core/path.js";
import type { TestVfs } from "../vfs-test-fs.js";

type ProcessLookup =
  | { readonly path: string; readonly kind: "dir" | "socket" | "other" }
  | { readonly path: string; readonly kind: "symlink"; readonly target: string }
  | { readonly path: string; readonly kind: "file"; readonly executable: boolean };

function canonicalPath(fs: TestVfs, relative: string): string {
  const slash = relative.lastIndexOf("/");
  const parent = slash < 0 ? "." : relative.slice(0, slash) || ".";
  const realParent = fs.realpath(fs.preopen("/"), parent, true);
  if (typeof realParent === "number") throw new FilesystemError(realParent);
  return normalize(`${realParent}/${slash < 0 ? relative : relative.slice(slash + 1)}`);
}

function lookupResolved(fs: TestVfs, relative: string): ProcessLookup | undefined {
  const resolved = fs.resolve(fs.preopen("/"), relative, false, true);
  if (typeof resolved === "number") throw new FilesystemError(resolved);
  if (resolved.node === undefined) return undefined;
  const stat = fs.stat(resolved.node);
  const path = canonicalPath(fs, relative);
  if (stat.kind === "directory") return { path, kind: "dir" };
  if (stat.kind === "symlink") return { path, kind: "symlink", target: fs.readlink(resolved.node) };
  if (stat.kind === "socket") return { path, kind: "socket" };
  if (stat.kind === "file") {
    return { path, kind: "file", executable: ((stat.mode ?? 0) & 0o100) !== 0 };
  }
  return { path, kind: "other" };
}

/** The process-layer view of one absolute path: canonical parent, final component unfollowed. */
export function lookupProcessPath(fs: TestVfs, path: string): ProcessLookup | undefined {
  const relative = path.replace(/^\/+/, "").replace(/^(?:\.\.\/)+/, "") || ".";
  try {
    return lookupResolved(fs, relative);
  } catch (error) {
    if (error instanceof FilesystemError && error.errno === 44) return undefined;
    throw error;
  }
}
