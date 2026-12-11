import { decodePathBytes } from "../../core/path-bytes.js"
import { encodeBytePath } from "../bytes.js"
import type { VfsEngine } from "../engine.js"
import type { RetainedDirRef, SocketNodeIdentity } from "../engine-helpers.js"
import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js"
import type { FsContext, FsContextTable } from "../kernel/process-table.js"
import { ACCESS_WRITE } from "../permissions.js"
import type { VfsRootedFilesystem } from "../rooted.js"
import { PATH_MAX, RootBinding, type CallerContext, type InodeId, type MountId } from "../types.js"
import {
  EBADF as WASI_EBADF,
  EIO as WASI_EIO,
  ENOENT as WASI_ENOENT,
  ENOTCAPABLE as WASI_ENOTCAPABLE,
} from "../../core/control/errno.js"
import { posixToWasiErrno } from "../wasi/errno-map.js"
import type { HandledRequest } from "./page-replies.js"
import {
  KernelRequestType,
  kernelRequestGuard,
  type KernelRequestOf,
  type PosixBoundSocketPath,
  type PosixSocketKey,
} from "./protocol.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { OfdResourceKind } from "../kernel/ofd.js"

const SOCKET_SCOPE_REQUESTS = [
  KernelRequestType.OPEN_DIR_HANDLE,
  KernelRequestType.CLOSE_DIR_HANDLE,
  KernelRequestType.OPEN_SOCKET_SCOPE,
  KernelRequestType.SCOPE_BIND_SOCKET,
  KernelRequestType.SCOPE_CONNECT_SOCKET,
  KernelRequestType.SCOPE_UNBIND_SOCKET,
  KernelRequestType.CLOSE_SOCKET_SCOPE,
  KernelRequestType.BIND_PROCESS_SOCKET_PATH,
  KernelRequestType.COMMIT_SOCKET_PATH,
  KernelRequestType.ROLLBACK_SOCKET_PATH,
  KernelRequestType.CONNECT_PROCESS_SOCKET_PATH,
] as const

export type SocketScopeRequest = KernelRequestOf<(typeof SOCKET_SCOPE_REQUESTS)[number]>

/** The directory-handle, socket-scope and POSIX socket-path requests `SocketScopes` answers. */
export const isSocketScopeRequest = kernelRequestGuard(SOCKET_SCOPE_REQUESTS)

interface RetainedDirEntry {
  /** Bound to the directory inode, so renames never redirect it. */
  readonly root: VfsRootedFilesystem
  readonly mountId: MountId
  readonly ino: InodeId
  /** The lease plus every scope opened from it; the root closes when the last one releases. */
  refs: number
}

interface SocketBindingEntry {
  readonly parentRoot: VfsRootedFilesystem
  readonly leaf: Uint8Array
  readonly ino: InodeId
}

interface SocketScopeEntry {
  readonly dir: RetainedDirEntry
  readonly ref: RetainedDirRef
  readonly rootIno: number
  readonly caller: CallerContext
  readonly bindings: Map<number, SocketBindingEntry>
}

export interface BoundScopeSocket {
  readonly binding: {
    readonly node: number
    readonly parent: number
    readonly ino: number
    readonly parentIno: number
    readonly mountKey: number
  }
  readonly name: string
}

function validatePosixSocketPath(rawPath: string): Uint8Array {
  if (rawPath.length === 0) throw new VfsErrnoError(Errno.ENOENT, "Empty socket pathname")
  if (rawPath.includes("\0")) throw new VfsErrnoError(Errno.EINVAL, "NUL byte in socket pathname")
  const bytes = encodeBytePath(rawPath)
  if (bytes.byteLength > PATH_MAX) {
    throw new VfsErrnoError(Errno.ENAMETOOLONG, "Socket pathname exceeds PATH_MAX")
  }
  return bytes
}

/** Whether any slot of the process, its runtime's own preopens included, holds the directory. */
function contextHoldsDirectory(proc: FsContext, mountId: MountId, ino: InodeId): boolean {
  for (const entry of proc.fds.heldEntries()) {
    const res = entry.ofd.resource
    if (
      res.kind === OfdResourceKind.VFS &&
      res.file.mountId === mountId &&
      res.file.inode === ino
    ) {
      return true
    }
  }
  return false
}

function mapScopeError(err: unknown): number {
  if (!isVfsErrnoError(err)) return WASI_EIO
  if (err.errno === Errno.EPERM) return WASI_ENOTCAPABLE
  return posixToWasiErrno(err.errno)
}

function normalizeScopeRelative(rawPath: string): Uint8Array {
  const bytes = encodeBytePath(rawPath)
  // The limit counts the path as the guest wrote it, before its leading slashes are dropped.
  if (bytes.byteLength > PATH_MAX) {
    throw new VfsErrnoError(Errno.ENAMETOOLONG, "Socket pathname exceeds PATH_MAX")
  }
  let start = 0
  while (bytes[start] === 0x2f) start++
  if (start === bytes.byteLength) throw new VfsErrnoError(Errno.EINVAL, "Empty socket pathname")
  return bytes.subarray(start)
}

async function releaseDir(entry: RetainedDirEntry): Promise<void> {
  entry.refs--
  if (entry.refs === 0) await entry.root.close().catch(() => {})
}

function processHoldsDirectory(
  processTable: FsContextTable,
  context: number,
  mountId: MountId,
  ino: InodeId,
): boolean {
  const proc = processTable.getProcess(context)
  if (!proc) return false
  return contextHoldsDirectory(proc, mountId, ino)
}

function isReplacedEntryError(err: unknown): boolean {
  if (!isVfsErrnoError(err)) return false
  return err.errno === Errno.ENOENT || err.errno === Errno.ESTALE || err.errno === Errno.EEXIST
}

/**
 * Unlink `leaf` only while it is still the socket `ino`. The observed entry version is the
 * condition of the unlink mutation itself, so a replacement made after the check survives.
 * Resolves false when the entry is gone or no longer that socket.
 */
export async function unlinkSocketEntry(
  parent: VfsRootedFilesystem,
  leaf: Uint8Array,
  ino: InodeId,
): Promise<boolean> {
  try {
    const current = await parent.stat(leaf, { follow: false })
    if (current.kind !== NodeKinds.SOCKET || current.ino !== ino) return false
    return await parent.unlink(leaf, { ifVersion: current.version })
  } catch (err) {
    if (isReplacedEntryError(err)) return false
    throw err
  }
}

/**
 * Kernel-owned directory leases and capability-confined Unix domain socket scopes.
 * Each bound socket retains its parent `VfsRootedFilesystem` handle so cleanup unlinks the
 * original edge even after ancestor renames, enforces parent write permissions, and refuses
 * to unlink a replacement created at the same pathname.
 */
/**
 * The leaf to create in its pinned parent. A trailing slash stays on it, so creation fails as
 * Linux's bind does: EADDRINUSE when the name exists, ENOENT when it does not.
 */
function creationLeaf(leaf: Uint8Array, trailingSlash: boolean): Uint8Array {
  if (!trailingSlash) return leaf
  const slashed = new Uint8Array(leaf.byteLength + 1)
  slashed.set(leaf)
  slashed[leaf.byteLength] = 0x2f
  return slashed
}

export class SocketScopeRegistry {
  private readonly dirHandles = new Map<number, RetainedDirEntry>()
  private readonly scopes = new Map<number, SocketScopeEntry>()
  private readonly posixBindings = new Map<number, SocketBindingEntry>()
  private readonly rootKeys = new Map<string, number>()
  private nextDirHandleId = 1
  private nextScopeId = 1
  private nextBindingId = 1
  private nextRollbackId = 1
  private nextRootKey = 1

  constructor(
    private readonly engine: VfsEngine,
    private readonly processTable: FsContextTable,
  ) {}

  private canonicalRootKey(mountId: MountId, ino: InodeId): number {
    const key = `${mountId}:${ino}`
    const existing = this.rootKeys.get(key)
    if (existing !== undefined) return existing
    const assigned = this.nextRootKey++
    this.rootKeys.set(key, assigned)
    return assigned
  }

  async openDirHandle(path: string): Promise<{ readonly handle: number; readonly ino: number }> {
    const root = await this.engine.openRoot(encodeBytePath(path), { binding: RootBinding.INODE })
    const handle = this.nextDirHandleId++
    this.dirHandles.set(handle, { root, mountId: root.mountId, ino: root.rootInode, refs: 1 })
    return { handle, ino: Number(root.rootInode) }
  }

  async closeDirHandle(handle: number): Promise<void> {
    const entry = this.dirHandles.get(handle)
    if (!entry) return
    this.dirHandles.delete(handle)
    await releaseDir(entry)
  }

  async openScope(
    context: number,
    dirHandle: number,
    caller: CallerContext,
  ): Promise<{ readonly scopeId: number; readonly rootIno: number }> {
    const dir = this.dirHandles.get(dirHandle)
    if (!dir) throw new VfsErrnoError(Errno.EPERM, "Unknown directory handle")
    if (!processHoldsDirectory(this.processTable, context, dir.mountId, dir.ino)) {
      throw new VfsErrnoError(Errno.EPERM, "Guest process does not hold directory capability")
    }
    const live = await dir.root.stat(".")
    if (live.nlink === 0n) throw new VfsErrnoError(Errno.ENOENT, "Directory has been removed")
    if (!this.dirHandles.has(dirHandle)) throw new VfsErrnoError(Errno.EPERM, "Lease released")
    // Share the authenticated directory's own capability: nothing is re-resolved by path, so
    // a rename after the check cannot substitute another directory.
    dir.refs++
    const rootIno = this.canonicalRootKey(dir.mountId, dir.ino)
    const scopeId = this.nextScopeId++
    this.scopes.set(scopeId, {
      dir,
      ref: { mountId: dir.mountId, dirIno: dir.ino },
      rootIno,
      caller,
      bindings: new Map(),
    })
    return { scopeId, rootIno }
  }

  async bind(
    scopeId: number,
    rawPath: string,
  ): Promise<BoundScopeSocket | { readonly error: number }> {
    const scope = this.scopes.get(scopeId)
    if (!scope) return { error: WASI_EBADF }
    let parentRoot: VfsRootedFilesystem | undefined
    try {
      const rel = normalizeScopeRelative(rawPath)
      const parent = await this.engine
        .wasiOpsHost()
        .openParentRoot(rel, scope.caller, scope.ref, false)
      parentRoot = parent.parentRoot
      // Create the leaf inside the pinned parent, never by re-walking `rel`: the binding's
      // recorded parent is the directory the socket was created in.
      const created = await this.engine.createSocketNode(
        creationLeaf(parent.leaf, parent.trailingSlash),
        scope.caller,
        { mountId: parentRoot.mountId, dirIno: parentRoot.rootInode },
        true,
      )
      const bindingId = this.nextBindingId++
      scope.bindings.set(bindingId, {
        parentRoot,
        leaf: parent.leaf,
        ino: created.ino,
      })
      parentRoot = undefined
      return {
        binding: {
          node: bindingId,
          parent: scopeId,
          ino: Number(created.ino),
          parentIno: Number(parent.parentRoot.rootInode),
          mountKey: created.mountKey,
        },
        name: decodePathBytes(parent.leaf),
      }
    } catch (err) {
      if (parentRoot) await parentRoot.close().catch(() => {})
      return { error: mapScopeError(err) }
    }
  }

  async connect(
    scopeId: number,
    rawPath: string,
  ): Promise<{ readonly mountKey: number; readonly ino: number } | { readonly error: number }> {
    const scope = this.scopes.get(scopeId)
    if (!scope) return { error: WASI_EBADF }
    try {
      const rel = normalizeScopeRelative(rawPath)
      const resolved = await this.engine.resolveSocketNode(rel, scope.caller, scope.ref, true)
      return { mountKey: resolved.mountKey, ino: Number(resolved.ino) }
    } catch (err) {
      return { error: mapScopeError(err) }
    }
  }

  private requireRootedContext(
    contextKey: bigint,
    contextIncarnation: bigint,
  ): { readonly proc: FsContext; readonly rootIno: number } {
    const proc = this.processTable.getByContextKey(contextKey)
    if (!proc || !proc.alive || proc.incarnation !== contextIncarnation) {
      throw new VfsErrnoError(Errno.ESRCH, `Context ${contextKey} is no longer active`)
    }
    const root = this.engine.rootMountIdentity()
    if (!contextHoldsDirectory(proc, root.mountId, root.rootIno)) {
      throw new VfsErrnoError(Errno.EPERM, "Process does not hold root directory capability")
    }
    return { proc, rootIno: this.canonicalRootKey(root.mountId, root.rootIno) }
  }

  async bindProcessSocketPath(
    contextKey: bigint,
    contextIncarnation: bigint,
    rawPath: string,
  ): Promise<PosixBoundSocketPath> {
    const { proc } = this.requireRootedContext(contextKey, contextIncarnation)
    const bytes = validatePosixSocketPath(rawPath)
    let pinnedCwd = proc.cwdRef ? this.engine.cloneRetainedDirectory(proc.cwdRef) : undefined
    let parentRoot: VfsRootedFilesystem | undefined
    let leaf: Uint8Array
    let created: SocketNodeIdentity
    try {
      const parent = await this.engine.openParentRootForPath(bytes, proc.caller, pinnedCwd)
      parentRoot = parent.parentRoot
      leaf = parent.leaf
      created = await this.engine.createSocketNode(
        creationLeaf(leaf, parent.trailingSlash),
        proc.caller,
        { mountId: parentRoot.mountId, dirIno: parentRoot.rootInode },
        true,
        0o777,
      )
    } catch (err) {
      if (parentRoot) await parentRoot.close().catch(() => {})
      throw err
    } finally {
      if (pinnedCwd) {
        const ref = pinnedCwd
        pinnedCwd = undefined
        await this.engine.releaseRetainedDirectory(ref).catch(() => {})
      }
    }
    let live: { readonly proc: FsContext; readonly rootIno: number }
    try {
      live = this.requireRootedContext(contextKey, contextIncarnation)
    } catch (err) {
      await unlinkSocketEntry(parentRoot, leaf, created.ino).catch(() => {})
      await parentRoot.close().catch(() => {})
      throw err
    }
    const rollbackId = this.nextRollbackId++
    this.posixBindings.set(rollbackId, {
      parentRoot,
      leaf,
      ino: created.ino,
    })
    return {
      rootIno: live.rootIno,
      mountKey: created.mountKey,
      ino: Number(created.ino),
      rollbackId,
    }
  }

  async commitProcessSocketPath(rollbackId: number): Promise<void> {
    const entry = this.posixBindings.get(rollbackId)
    if (!entry) return
    this.posixBindings.delete(rollbackId)
    await entry.parentRoot.close().catch(() => {})
  }

  async rollbackProcessSocketPath(rollbackId: number): Promise<void> {
    const entry = this.posixBindings.get(rollbackId)
    if (!entry) return
    this.posixBindings.delete(rollbackId)
    try {
      await unlinkSocketEntry(entry.parentRoot, entry.leaf, entry.ino)
    } finally {
      await entry.parentRoot.close().catch(() => {})
    }
  }

  async connectProcessSocketPath(
    contextKey: bigint,
    contextIncarnation: bigint,
    rawPath: string,
  ): Promise<PosixSocketKey> {
    const { proc } = this.requireRootedContext(contextKey, contextIncarnation)
    const bytes = validatePosixSocketPath(rawPath)
    let pinnedCwd = proc.cwdRef ? this.engine.cloneRetainedDirectory(proc.cwdRef) : undefined
    let resolved: SocketNodeIdentity
    try {
      resolved = await this.engine.resolveSocketNode(
        bytes,
        proc.caller,
        pinnedCwd,
        false,
        ACCESS_WRITE,
      )
    } finally {
      if (pinnedCwd) {
        const ref = pinnedCwd
        pinnedCwd = undefined
        await this.engine.releaseRetainedDirectory(ref).catch(() => {})
      }
    }
    const live = this.requireRootedContext(contextKey, contextIncarnation)
    return { rootIno: live.rootIno, mountKey: resolved.mountKey, ino: Number(resolved.ino) }
  }

  async unbind(scopeId: number, bindingId: number, unlink: boolean): Promise<number> {
    const scope = this.scopes.get(scopeId)
    const entry = scope?.bindings.get(bindingId)
    if (!scope || !entry) return WASI_EBADF
    if (!unlink) {
      scope.bindings.delete(bindingId)
      await entry.parentRoot.close().catch(() => {})
      return 0
    }
    try {
      const removed = await unlinkSocketEntry(entry.parentRoot, entry.leaf, entry.ino)
      scope.bindings.delete(bindingId)
      await entry.parentRoot.close().catch(() => {})
      return removed ? 0 : WASI_ENOENT
    } catch (err) {
      return mapScopeError(err)
    }
  }

  async discardBinding(scopeId: number, bindingId: number): Promise<void> {
    const bindings = this.scopes.get(scopeId)?.bindings
    const entry = bindings?.get(bindingId)
    if (!bindings || !entry) return
    bindings.delete(bindingId)
    try {
      await unlinkSocketEntry(entry.parentRoot, entry.leaf, entry.ino)
    } finally {
      await entry.parentRoot.close()
    }
  }

  async closeScope(scopeId: number): Promise<void> {
    const scope = this.scopes.get(scopeId)
    if (!scope) return
    this.scopes.delete(scopeId)
    const bindings = Array.from(scope.bindings.values())
    scope.bindings.clear()
    for (const entry of bindings) {
      await entry.parentRoot.close().catch(() => {})
    }
    await releaseDir(scope.dir)
  }

  async closeAll(): Promise<void> {
    for (const rollbackId of Array.from(this.posixBindings.keys())) {
      await this.rollbackProcessSocketPath(rollbackId).catch(() => {})
    }
    for (const scopeId of Array.from(this.scopes.keys())) {
      await this.closeScope(scopeId)
    }
    for (const handle of Array.from(this.dirHandles.keys())) {
      await this.closeDirHandle(handle)
    }
  }

  /** Dispatch socket-scope and POSIX socket-path control RPCs owned by this registry. */
  async dispatch(req: SocketScopeRequest): Promise<HandledRequest> {
    switch (req.type) {
      case KernelRequestType.OPEN_DIR_HANDLE: {
        const result = await this.openDirHandle(req.path)
        return {
          response: { id: req.id, ok: true, result },
          settle: async (delivered) => {
            if (!delivered) await this.closeDirHandle(result.handle)
          },
        }
      }
      case KernelRequestType.CLOSE_DIR_HANDLE:
        await this.closeDirHandle(req.handle)
        return { response: { id: req.id, ok: true } }
      case KernelRequestType.OPEN_SOCKET_SCOPE: {
        const result = await this.openScope(req.context, req.dirHandle, req.caller)
        return {
          response: { id: req.id, ok: true, result },
          settle: async (delivered) => {
            if (!delivered) await this.closeScope(result.scopeId)
          },
        }
      }
      case KernelRequestType.SCOPE_BIND_SOCKET: {
        const result = await this.bind(req.scopeId, req.path)
        if ("error" in result) return { response: { id: req.id, ok: true, result } }
        return {
          response: { id: req.id, ok: true, result },
          settle: async (delivered) => {
            if (!delivered) await this.discardBinding(req.scopeId, result.binding.node)
          },
        }
      }
      case KernelRequestType.SCOPE_CONNECT_SOCKET:
        return {
          response: { id: req.id, ok: true, result: await this.connect(req.scopeId, req.path) },
        }
      case KernelRequestType.SCOPE_UNBIND_SOCKET:
        return {
          response: {
            id: req.id,
            ok: true,
            result: await this.unbind(req.scopeId, req.bindingId, req.unlink),
          },
        }
      case KernelRequestType.CLOSE_SOCKET_SCOPE:
        await this.closeScope(req.scopeId)
        return { response: { id: req.id, ok: true } }
      case KernelRequestType.BIND_PROCESS_SOCKET_PATH: {
        const result = await this.bindProcessSocketPath(
          req.contextKey,
          req.contextIncarnation,
          req.path,
        )
        return {
          response: { id: req.id, ok: true, result },
          settle: async (delivered) => {
            if (!delivered) await this.rollbackProcessSocketPath(result.rollbackId)
          },
        }
      }
      case KernelRequestType.COMMIT_SOCKET_PATH:
        await this.commitProcessSocketPath(req.rollbackId)
        return { response: { id: req.id, ok: true } }
      case KernelRequestType.ROLLBACK_SOCKET_PATH:
        await this.rollbackProcessSocketPath(req.rollbackId)
        return { response: { id: req.id, ok: true } }
      case KernelRequestType.CONNECT_PROCESS_SOCKET_PATH:
        return {
          response: {
            id: req.id,
            ok: true,
            result: await this.connectProcessSocketPath(
              req.contextKey,
              req.contextIncarnation,
              req.path,
            ),
          },
        }
    }
  }
}
