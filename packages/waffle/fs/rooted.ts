import { FilesystemError } from "../core/filesystem.js";
import { isCanonicalPath } from "../core/path-bytes.js";

/** An exact revision of a filesystem entry. Keep this value with the bytes it describes. */
export type FilesystemVersion = `${string}:${bigint}`;

export interface RootedFilesystemBinding {
  readonly path: string;
  readonly workspace: string;
  readonly id: bigint;
}

export interface RootedFileSnapshot {
  readonly bytes: Uint8Array;
  readonly version: FilesystemVersion;
}

export const ROOTED_READ_HEADER_BYTES = 77;

function relativePath(path: string): boolean {
  return (
    isCanonicalPath(path) &&
    !path.includes("\0") &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

export function rootedPath(value: unknown, allowRoot = false): string {
  if (allowRoot && value === ".") return value;
  if (typeof value !== "string" || !relativePath(value)) throw new FilesystemError(28);
  return value;
}

export function absoluteRoot(value: unknown): string {
  if (value === "/") return value;
  if (typeof value !== "string" || !value.startsWith("/") || !relativePath(value.slice(1)))
    throw new FilesystemError(28);
  return value;
}

export function rootedBinding(value: unknown): RootedFilesystemBinding {
  if (
    !value ||
    typeof value !== "object" ||
    !("path" in value) ||
    !("id" in value) ||
    typeof value.id !== "bigint" ||
    value.id <= 0n ||
    value.id >= 1n << 128n ||
    !("workspace" in value) ||
    typeof value.workspace !== "string" ||
    !/^[0-9a-f-]{36}$/.test(value.workspace)
  )
    throw new FilesystemError(28);
  return { path: absoluteRoot(value.path), id: value.id, workspace: value.workspace };
}

export function isFilesystemVersion(value: unknown): value is FilesystemVersion {
  return typeof value === "string" && /^[0-9a-f-]{36}:[1-9][0-9]{0,38}$/.test(value);
}

/** Keep the version with the exact payload without JSON-encoding file bytes on the wire. */
export function allocateRootedRead(version: FilesystemVersion, size: number) {
  const header = new TextEncoder().encode(version);
  const frame = new Uint8Array(1 + header.length + size);
  frame[0] = header.length;
  frame.set(header, 1);
  return { frame, payload: frame.subarray(1 + header.length) };
}

export function decodeRootedRead(frame: Uint8Array): RootedFileSnapshot {
  const start = 1 + (frame[0] ?? 0);
  const version = new TextDecoder().decode(frame.subarray(1, start));
  if (start > frame.length || !isFilesystemVersion(version)) throw new FilesystemError(29);
  return { bytes: frame.subarray(start), version };
}
