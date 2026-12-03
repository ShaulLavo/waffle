import { Errno, VfsErrnoError } from "../errno.js";
import type { WorkspaceMetadata } from "./types.js";

/** The most UTF-8 bytes a workspace's metadata may take as JSON. */
export const MAX_WORKSPACE_METADATA_BYTES = 4096;

const invalid = (message: string): VfsErrnoError => new VfsErrnoError(Errno.EINVAL, message);
const tooLarge = (): VfsErrnoError =>
  new VfsErrnoError(
    Errno.EFBIG,
    `Workspace metadata exceeds ${MAX_WORKSPACE_METADATA_BYTES} bytes of JSON`,
  );

function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** The values nested in one JSON value. Anything JSON cannot carry exactly fails `EINVAL`. */
function jsonChildren(value: unknown): readonly unknown[] {
  if (value === null || typeof value === "string" || typeof value === "boolean") return [];
  if (typeof value === "number") {
    if (Number.isFinite(value)) return [];
    throw invalid("Workspace metadata numbers must be finite");
  }
  if (typeof value !== "object") throw invalid(`Workspace metadata cannot hold a ${typeof value}`);
  if (Array.isArray(value)) return Array.from(value, (item: unknown) => item);
  if (!isPlainObject(value)) throw invalid("Workspace metadata objects must be plain objects");
  return Object.values(value);
}

/**
 * A detached copy of `metadata` once it is checked to be a plain JSON object within the size
 * bound. Every JSON value takes at least one byte, so the walk stops after the byte bound's
 * worth of values, which also ends a cyclic one.
 */
export function checkedWorkspaceMetadata(metadata: unknown): WorkspaceMetadata {
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) {
    throw invalid("Workspace metadata must be a JSON object");
  }
  const pending: unknown[] = [metadata];
  for (let visited = 0; pending.length > 0; visited++) {
    if (visited >= MAX_WORKSPACE_METADATA_BYTES) throw tooLarge();
    for (const child of jsonChildren(pending.pop())) pending.push(child);
  }
  const text = JSON.stringify(metadata);
  if (new TextEncoder().encode(text).byteLength > MAX_WORKSPACE_METADATA_BYTES) throw tooLarge();
  return JSON.parse(text) as WorkspaceMetadata;
}
