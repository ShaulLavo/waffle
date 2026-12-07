import { decodePathBytes } from "../core/path-bytes.js";
import { bytesEqual, encodeBytePath } from "./bytes.js";
import {
  reconstructCanonicalDirPath,
  type ExistingTarget,
  type MountNode,
  type ResolvePolicy,
  type RetainedDirRef,
} from "./engine-helpers.js";
import { Errno, isVfsErrnoError, VfsErrnoError } from "./errno.js";
import { readFromRevision } from "./ofd.js";
import { retryVanishedInode, useWalkedInode } from "./walk-retry.js";
import {
  ACCESS_EXEC,
  assertOwnerOrRoot,
  assertWritableMount,
  checkInodeAccess,
  normalizeChmodMode,
} from "./permissions.js";
import {
  DEFAULT_GUEST_GID,
  DEFAULT_GUEST_UID,
  ROOT_CALLER,
  type BytePath,
  type CallerContext,
  type FileIdentity,
  type FilesystemDriver,
  type InodeId,
  type NodeKind,
  type InodeRecord,
  type MountFlags,
  type MountId,
} from "./types.js";

export type ResolvedExecutablePath =
  | { readonly path: string; readonly kind: "file"; readonly executable: boolean }
  | { readonly path: string; readonly kind: "dir" | "socket" | "other" }
  | { readonly path: string; readonly kind: "symlink"; readonly target: string };

export type MatchedFileContent =
  | { readonly matched: true; readonly file: FileIdentity }
  | { readonly matched: false };

export const DEFAULT_EXEC_CALLER: CallerContext = Object.freeze({
  uid: DEFAULT_GUEST_UID,
  gid: DEFAULT_GUEST_GID,
  groups: [],
  pid: 1,
  umask: 0,
});

export interface ResolveExecutableOptions {
  readonly cwd?: RetainedDirRef;
  readonly allowRelative?: boolean;
  readonly followFinal?: boolean;
}

export interface EngineHostOpsBridge {
  requireRootMount(): MountNode;
  unconfinedPolicy(
    root: MountNode,
    caller: CallerContext,
    followFinal: boolean,
    cwd?: RetainedDirRef,
  ): ResolvePolicy;
  resolveExisting(rawPath: Uint8Array, policy: ResolvePolicy): Promise<ExistingTarget>;
  readResolvedLink(target: ExistingTarget, caller: CallerContext): Promise<Uint8Array>;
  runSerializedMutation<T>(fn: () => Promise<T>): Promise<T>;
  emitMutationAndInvalidate(event: {
    readonly mountId: MountId;
    readonly driver: FilesystemDriver;
    readonly mutation: bigint;
    readonly kind: "metadata";
    readonly entryKind: NodeKind;
    readonly file: FileIdentity;
    readonly inode: InodeId;
  }): Promise<void>;
  retainMountRef(mountId: MountId): void;
  releaseMountRef(mountId: MountId): Promise<void>;
}

/**
 * Resolve an absolute path for executable admission under `caller` (default guest `1000:1000`)
 * without following a final symlink. Enforces ancestor search permissions, preserves canonical
 * paths and final symlink targets, classifies `device`/`fifo` as `"other"`, and evaluates
 * regular-file execute access via `checkInodeAccess` (deferring mount `noexec` to `exec-leases`).
 */
export function resolveExecutablePathOp(
  bridge: EngineHostOpsBridge,
  path: BytePath,
  caller: CallerContext = DEFAULT_EXEC_CALLER,
  options?: ResolveExecutableOptions,
): Promise<ResolvedExecutablePath | undefined> {
  const raw = encodeBytePath(path);
  const allowRelative = options?.allowRelative === true || options?.cwd !== undefined;
  if (raw.byteLength === 0 || (!allowRelative && raw[0] !== 0x2f)) {
    return Promise.reject(
      new VfsErrnoError(Errno.EINVAL, "Path resolution requires an absolute path"),
    );
  }
  const followFinal = options?.followFinal === true;
  return retryVanishedInode(() =>
    resolveExecutablePathOnce(bridge, raw, caller, options?.cwd, followFinal),
  );
}

async function resolveExecutablePathOnce(
  bridge: EngineHostOpsBridge,
  raw: Uint8Array,
  caller: CallerContext,
  cwd: RetainedDirRef | undefined,
  followFinal: boolean,
): Promise<ResolvedExecutablePath | undefined> {
  const root = bridge.requireRootMount();
  let finalParent:
    | { readonly mount: MountNode; readonly ino: InodeId; readonly leaf: Uint8Array }
    | undefined;
  let target: ExistingTarget;
  try {
    target = await bridge.resolveExisting(raw, {
      ...bridge.unconfinedPolicy(root, caller, followFinal, cwd),
      onFinalParent: (mount, ino, leaf) => {
        finalParent = { mount, ino, leaf };
      },
    });
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) return undefined;
    throw err;
  }
  if (target.inode.kind === "directory") {
    const canonical = await reconstructCanonicalDirPath(target.mount, target.inode.ino);
    return { path: decodePathBytes(canonical), kind: "dir" };
  }
  const resolved = await formatResolvedLeafPath(finalParent);
  if (target.inode.kind === "symlink") {
    const link = await bridge.readResolvedLink(target, caller);
    return { path: resolved, kind: "symlink", target: decodePathBytes(link) };
  }
  if (target.inode.kind === "socket") return { path: resolved, kind: "socket" };
  if (target.inode.kind !== "file") return { path: resolved, kind: "other" };
  return {
    path: resolved,
    kind: "file",
    executable: canExecuteInode(caller, target.inode, target.mount.flags),
  };
}

/**
 * Host `chmod`: resolves across the full page namespace as `ROOT_CALLER` (following symlinks)
 * and mutates the target inode under a single serialized mutation lock.
 */
export async function chmodPathOp(
  bridge: EngineHostOpsBridge,
  path: BytePath,
  mode: number,
  caller: CallerContext = ROOT_CALLER,
): Promise<void> {
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid mode: ${mode}`);
  }
  if ((mode & 0o6000) !== 0) {
    throw new VfsErrnoError(Errno.ENOTSUP, "Set-user-ID and set-group-ID bits are not supported");
  }
  await bridge.runSerializedMutation(async () => {
    const root = bridge.requireRootMount();
    const target = await bridge.resolveExisting(
      encodeBytePath(path),
      bridge.unconfinedPolicy(root, caller, true),
    );
    assertWritableMount(target.mount.flags);
    assertOwnerOrRoot(caller, target.inode);
    if ((mode & 0o1000) !== 0 && target.inode.kind !== "directory") {
      throw new VfsErrnoError(Errno.ENOTSUP, "Sticky bit is only supported on directories");
    }
    const normalized = normalizeChmodMode(caller, target.inode, mode);
    const applied = await target.mount.driver.apply(caller, {
      kind: "chmod",
      inode: target.inode.ino,
      mode: normalized,
    });
    const updated = applied.inode ?? target.inode;
    await bridge.emitMutationAndInvalidate({
      mountId: target.mount.id,
      driver: target.mount.driver,
      mutation: applied.mutationSeq,
      kind: "metadata",
      entryKind: updated.kind,
      file: updated.fileIdentity,
      inode: updated.ino,
    });
  });
}

/**
 * Read-only, bounded, no-follow `ROOT_CALLER` check that `path` is a regular file whose live
 * revision matches `expected` bytes (and optionally one of `ifIdentities`). Never calls
 * `runRootedPublish` or requires a writable mount.
 */
export async function matchFileContentOp(
  bridge: EngineHostOpsBridge,
  path: BytePath,
  expected: Uint8Array,
  ifIdentities?: readonly FileIdentity[],
): Promise<MatchedFileContent> {
  if (ifIdentities !== undefined && ifIdentities.length === 0) return { matched: false };
  const raw = encodeBytePath(path);
  const root = bridge.requireRootMount();
  return retryVanishedInode(async () => {
    const target = await resolveNoFollowTarget(bridge, root, raw);
    if (!target || target.inode.kind !== "file") return { matched: false };
    const file = target.inode.fileIdentity;
    if (ifIdentities !== undefined && !ifIdentities.includes(file)) return { matched: false };
    bridge.retainMountRef(target.mount.id);
    try {
      const matched = await inodeMatchesExpected(target.mount.driver, target.inode, expected);
      return matched ? { matched: true, file } : { matched: false };
    } finally {
      await bridge.releaseMountRef(target.mount.id);
    }
  });
}

async function resolveNoFollowTarget(
  bridge: EngineHostOpsBridge,
  root: MountNode,
  raw: Uint8Array,
): Promise<ExistingTarget | undefined> {
  try {
    return await bridge.resolveExisting(raw, bridge.unconfinedPolicy(root, ROOT_CALLER, false));
  } catch (err) {
    if (isVfsErrnoError(err) && (err.errno === Errno.ENOENT || err.errno === Errno.ENOTDIR)) {
      return undefined;
    }
    throw err;
  }
}

async function formatResolvedLeafPath(
  parent:
    | { readonly mount: MountNode; readonly ino: InodeId; readonly leaf: Uint8Array }
    | undefined,
): Promise<string> {
  if (!parent) {
    throw new VfsErrnoError(Errno.ENOENT, "Resolved non-directory entry has no parent");
  }
  const parentDir = decodePathBytes(await reconstructCanonicalDirPath(parent.mount, parent.ino));
  const leaf = decodePathBytes(parent.leaf);
  return `${parentDir === "/" ? "" : parentDir}/${leaf}`;
}

function canExecuteInode(caller: CallerContext, inode: InodeRecord, flags: MountFlags): boolean {
  try {
    checkInodeAccess(caller, inode, ACCESS_EXEC, { ...flags, noexec: false });
    return true;
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.EACCES) return false;
    throw err;
  }
}

async function captureRevisionOrUnsupported(
  driver: FilesystemDriver,
  inode: InodeId,
): Promise<Awaited<ReturnType<FilesystemDriver["captureRevision"]>> | undefined> {
  try {
    return await useWalkedInode(driver.captureRevision(ROOT_CALLER, inode));
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.ENOTSUP) return undefined;
    throw err;
  }
}

async function inodeMatchesExpected(
  driver: FilesystemDriver,
  inode: InodeRecord,
  expected: Uint8Array,
): Promise<boolean> {
  const rev = await captureRevisionOrUnsupported(driver, inode.ino);
  if (!rev) return false;
  try {
    if (rev.size !== BigInt(expected.byteLength)) return false;
    if (expected.byteLength === 0) return true;
    const buf = new Uint8Array(expected.byteLength);
    const n = await readFromRevision(driver, rev, buf, 0n);
    return n === buf.byteLength && bytesEqual(buf, expected);
  } finally {
    driver.releaseRevision(rev);
  }
}
