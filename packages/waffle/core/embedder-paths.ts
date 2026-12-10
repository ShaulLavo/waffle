// Path records an embedder's FileSystem returns from resolve() and resolveCooperative().
// They are untrusted: each field is read exactly once into a core-owned record, so a getter or
// a later mutation of the embedder's object never reaches core after the check.

import { EINVAL } from "./control/errno.js";
import {
  FilesystemError,
  TtyDeviceKind,
  type CooperativePath,
  type FileHandle,
  type FileSystem,
  type ResolvedPath,
  type TtyDeviceIdentity,
} from "./filesystem.js";
import { isSyntheticFileName } from "./synthetic-files.js";
import { SyntheticKind, SyntheticName } from "./synthetic-names.js";

/** Why core refuses a `FileSystem.resolve()` result with EINVAL. */
const RESOLVE_CONTRACT =
  "FileSystem.resolve() must return an errno or a path record whose trailingSlash is true or false";

const INODE = "inode";
const ALIAS = "alias";
const TTY_DEVICE = "tty-device";
const PTS_SLOTS = 64;

/**
 * `fs.resolve()` with the embedder's result captured: an errno passes through, and anything but
 * a path record with handle fields and a boolean `trailingSlash` throws an EINVAL FilesystemError.
 */
export function resolvePath(
  fs: Pick<FileSystem, "resolve">,
  directory: FileHandle,
  path: string,
  followFinal?: boolean,
  rooted?: boolean,
): ResolvedPath | number {
  const result: unknown = fs.resolve(directory, path, followFinal, rooted);
  if (typeof result === "number") return result;
  const captured = capturedResolvedPath(result);
  if (captured === undefined) throw new FilesystemError(EINVAL, RESOLVE_CONTRACT);
  return captured;
}

/** A core-owned copy of a `resolveCooperative()` lease result, or undefined when it is malformed. */
export function capturedCooperativePath(value: unknown): CooperativePath | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const kind = record.kind;
  if (kind === INODE) return capturedInode(value);
  if (kind === ALIAS) return capturedAlias(record.logical);
  if (kind === SyntheticName.NULL) return { kind: SyntheticName.NULL };
  if (kind === SyntheticKind.SYNTHETIC_FILE) {
    const file = record.file;
    return isSyntheticFileName(file) ? { kind: SyntheticKind.SYNTHETIC_FILE, file } : undefined;
  }
  if (kind === TTY_DEVICE) return capturedTtyPath(record.device, record.mode);
  return undefined;
}

function capturedResolvedPath(value: unknown): ResolvedPath | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { parent, name, node, trailingSlash } = value as Record<string, unknown>;
  if (typeof name !== "string" || typeof trailingSlash !== "boolean") return undefined;
  if (!isLookupHandle(parent) || !isLookupHandle(node)) return undefined;
  return { parent, name, node, trailingSlash };
}

function capturedInode(value: object): CooperativePath | undefined {
  const resolved = capturedResolvedPath(value);
  return resolved === undefined ? undefined : { kind: INODE, ...resolved };
}

function capturedAlias(logical: unknown): CooperativePath | undefined {
  if (typeof logical !== "number" || !Number.isInteger(logical)) return undefined;
  if (logical < 0 || logical > 0xffff_ffff) return undefined;
  return { kind: ALIAS, logical };
}

function capturedTtyPath(device: unknown, mode: unknown): CooperativePath | undefined {
  const identity = capturedTtyDevice(device);
  if (identity === undefined) return undefined;
  if (mode === undefined) return { kind: TTY_DEVICE, device: identity };
  if (typeof mode !== "number" || !Number.isInteger(mode) || mode < 0) return undefined;
  return { kind: TTY_DEVICE, device: identity, mode };
}

function capturedTtyDevice(value: unknown): TtyDeviceIdentity | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { kind, slot, generation } = value as Record<string, unknown>;
  if (kind === TtyDeviceKind.PTMX || kind === TtyDeviceKind.TTY) return { kind };
  if (kind !== TtyDeviceKind.PTS) return undefined;
  if (typeof slot !== "number" || !Number.isInteger(slot) || slot < 0 || slot >= PTS_SLOTS)
    return undefined;
  if (typeof generation !== "number" || !Number.isInteger(generation)) return undefined;
  if (generation <= 0 || generation > 0xffff_ffff) return undefined;
  return { kind, slot, generation };
}

function isLookupHandle(value: unknown): value is FileHandle | undefined {
  return (
    value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
  );
}
