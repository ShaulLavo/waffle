import { decodePathBytes } from "../../core/path-bytes.js";
import { encodeBytePath } from "../bytes.js";
import type { VfsEngine } from "../engine.js";
import type { RetainedDirRef } from "../engine-helpers.js";
import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js";
import type { KernelProcessTable } from "../kernel/process-table.js";
import type { VfsRootedFilesystem } from "../rooted.js";
import { PATH_MAX, type CallerContext, type InodeId, type MountId } from "../types.js";
import { posixToWasiErrno } from "../wasi/errno-map.js";

const WASI_EBADF = 8;
const WASI_ENOENT = 44;
const WASI_ENOTCAPABLE = 76;

interface RetainedDirEntry {
  readonly root: VfsRootedFilesystem;
  readonly mountId: MountId;
  readonly ino: InodeId;
}

interface SocketBindingEntry {
  readonly parentRoot: VfsRootedFilesystem;
  readonly leaf: Uint8Array;
  readonly ino: InodeId;
}

interface SocketScopeEntry {
  readonly root: VfsRootedFilesystem;
  readonly ref: RetainedDirRef;
  readonly rootIno: number;
  readonly caller: CallerContext;
  readonly bindings: Map<number, SocketBindingEntry>;
}

export interface BoundScopeSocket {
  readonly binding: {
    readonly node: number;
    readonly parent: number;
    readonly ino: number;
    readonly parentIno: number;
  };
  readonly name: string;
}

function mapScopeError(err: unknown): number {
  if (!isVfsErrnoError(err)) return 29;
  if (err.errno === Errno.EPERM) return WASI_ENOTCAPABLE;
  return posixToWasiErrno(err.errno);
}

function normalizeScopeRelative(rawPath: string): Uint8Array {
  const bytes = encodeBytePath(rawPath);
  // The limit counts the path as the guest wrote it, before its leading slashes are dropped.
  if (bytes.byteLength > PATH_MAX) {
    throw new VfsErrnoError(Errno.ENAMETOOLONG, "Socket pathname exceeds PATH_MAX");
  }
  let start = 0;
  while (bytes[start] === 0x2f) start++;
  if (start === bytes.byteLength) throw new VfsErrnoError(Errno.EINVAL, "Empty socket pathname");
  return bytes.subarray(start);
}

function processHoldsDirectory(
  processTable: KernelProcessTable,
  pid: number,
  mountId: MountId,
  ino: InodeId,
): boolean {
  const proc = processTable.getProcess(pid);
  if (!proc) return false;
  for (const entry of proc.fds.listEntries()) {
    const res = entry.ofd.resource;
    if (res.kind === "dir_cap" && res.root.mountId === mountId && res.root.rootInode === ino) {
      return true;
    }
    if (res.kind === "vfs" && res.file.mountId === mountId && res.file.inode === ino) {
      return true;
    }
  }
  return false;
}

/**
 * Kernel-owned directory leases and capability-confined Unix domain socket scopes.
 * Each bound socket retains its parent `VfsRootedFilesystem` handle so cleanup unlinks the
 * original edge even after ancestor renames, enforces parent write permissions, and refuses
 * to unlink a replacement created at the same pathname.
 */
export class SocketScopeRegistry {
  private readonly dirHandles = new Map<number, RetainedDirEntry>();
  private readonly scopes = new Map<number, SocketScopeEntry>();
  private readonly rootKeys = new Map<string, number>();
  private nextDirHandleId = 1;
  private nextScopeId = 1;
  private nextBindingId = 1;
  private nextRootKey = 1;

  constructor(
    private readonly engine: VfsEngine,
    private readonly processTable: KernelProcessTable,
  ) {}

  private canonicalRootKey(mountId: MountId, ino: InodeId): number {
    const key = `${mountId}:${ino}`;
    const existing = this.rootKeys.get(key);
    if (existing !== undefined) return existing;
    const assigned = this.nextRootKey++;
    this.rootKeys.set(key, assigned);
    return assigned;
  }

  async openDirHandle(path: string): Promise<{ readonly handle: number; readonly ino: number }> {
    const root = await this.engine.openRoot(encodeBytePath(path));
    const handle = this.nextDirHandleId++;
    this.dirHandles.set(handle, { root, mountId: root.mountId, ino: root.rootInode });
    return { handle, ino: Number(root.rootInode) };
  }

  async closeDirHandle(handle: number): Promise<void> {
    const entry = this.dirHandles.get(handle);
    if (!entry) return;
    this.dirHandles.delete(handle);
    await entry.root.close().catch(() => {});
  }

  async openScope(
    pid: number,
    dirHandle: number,
    caller: CallerContext,
  ): Promise<{ readonly scopeId: number; readonly rootIno: number }> {
    const dir = this.dirHandles.get(dirHandle);
    if (!dir) throw new VfsErrnoError(Errno.EPERM, "Unknown directory handle");
    if (!processHoldsDirectory(this.processTable, pid, dir.mountId, dir.ino)) {
      throw new VfsErrnoError(Errno.EPERM, "Guest process does not hold directory capability");
    }
    const livePath = await this.engine.reconstructRetainedDirPath({
      mountId: dir.mountId,
      dirIno: dir.ino,
    });
    const root = await this.engine.openRoot(livePath);
    const rootIno = this.canonicalRootKey(root.mountId, root.rootInode);
    const scopeId = this.nextScopeId++;
    this.scopes.set(scopeId, {
      root,
      ref: { mountId: root.mountId, dirIno: root.rootInode },
      rootIno,
      caller,
      bindings: new Map(),
    });
    return { scopeId, rootIno };
  }

  async bind(
    scopeId: number,
    rawPath: string,
  ): Promise<BoundScopeSocket | { readonly error: number }> {
    const scope = this.scopes.get(scopeId);
    if (!scope) return { error: WASI_EBADF };
    let parentRoot: VfsRootedFilesystem | undefined;
    try {
      const rel = normalizeScopeRelative(rawPath);
      const parent = await this.engine
        .wasiOpsHost()
        .openParentRoot(rel, scope.caller, scope.ref, false);
      parentRoot = parent.parentRoot;
      const created = await this.engine.createSocketNode(rel, scope.caller, scope.ref, true);
      const bindingId = this.nextBindingId++;
      scope.bindings.set(bindingId, {
        parentRoot,
        leaf: parent.leaf,
        ino: created.ino,
      });
      parentRoot = undefined;
      return {
        binding: {
          node: bindingId,
          parent: scopeId,
          ino: Number(created.ino),
          parentIno: Number(parent.parentRoot.rootInode),
        },
        name: decodePathBytes(parent.leaf),
      };
    } catch (err) {
      if (parentRoot) await parentRoot.close().catch(() => {});
      return { error: mapScopeError(err) };
    }
  }

  async connect(
    scopeId: number,
    rawPath: string,
  ): Promise<{ readonly ino: number } | { readonly error: number }> {
    const scope = this.scopes.get(scopeId);
    if (!scope) return { error: WASI_EBADF };
    try {
      const rel = normalizeScopeRelative(rawPath);
      const resolved = await this.engine.resolveSocketNode(rel, scope.caller, scope.ref, true);
      return { ino: Number(resolved.ino) };
    } catch (err) {
      return { error: mapScopeError(err) };
    }
  }

  async unbind(scopeId: number, bindingId: number, unlink: boolean): Promise<number> {
    const scope = this.scopes.get(scopeId);
    const entry = scope?.bindings.get(bindingId);
    if (!scope || !entry) return WASI_EBADF;
    if (!unlink) {
      scope.bindings.delete(bindingId);
      await entry.parentRoot.close().catch(() => {});
      return 0;
    }
    try {
      const current = await entry.parentRoot.stat(entry.leaf, { follow: false });
      if (current.kind !== "socket" || current.ino !== entry.ino) {
        scope.bindings.delete(bindingId);
        await entry.parentRoot.close().catch(() => {});
        return WASI_ENOENT;
      }
      await entry.parentRoot.unlink(entry.leaf);
      scope.bindings.delete(bindingId);
      await entry.parentRoot.close().catch(() => {});
      return 0;
    } catch (err) {
      if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) {
        scope.bindings.delete(bindingId);
        await entry.parentRoot.close().catch(() => {});
        return WASI_ENOENT;
      }
      return mapScopeError(err);
    }
  }

  async closeScope(scopeId: number): Promise<void> {
    const scope = this.scopes.get(scopeId);
    if (!scope) return;
    this.scopes.delete(scopeId);
    const bindings = Array.from(scope.bindings.values());
    scope.bindings.clear();
    for (const entry of bindings) {
      await entry.parentRoot.close().catch(() => {});
    }
    await scope.root.close().catch(() => {});
  }

  async closeAll(): Promise<void> {
    for (const scopeId of Array.from(this.scopes.keys())) {
      await this.closeScope(scopeId);
    }
    for (const handle of Array.from(this.dirHandles.keys())) {
      await this.closeDirHandle(handle);
    }
  }
}
