import { validateMachineId } from "../../core/devices.js";
import type { WatchBatch } from "../../core/filesystem.js";
import { Errno, isVfsErrnoError } from "../errno.js";
import {
  UnsupportedFormatError,
  VfsError,
  type FilesystemWatchHandle,
  type FilesystemWatchOptions,
} from "../runtime-bridge.js";
import type { PathStat as VfsPathStat } from "../types.js";
import type { VfsWorkerHostClient } from "./host-client.js";
import type { HostWatchNotification } from "./protocol.js";

export interface PathStat {
  readonly kind: "file" | "dir" | "socket" | "symlink";
  readonly ino: number;
  readonly nlink: number;
  readonly size: number;
  readonly atime: number;
  readonly mtime: number;
  readonly ctime: number;
  readonly mode: number;
  /** The link text when `kind` is `"symlink"`. */
  readonly target?: string;
}

/** @public Storage engine selector for the runtime filesystem root. */
export type StorageKind = "opfs" | "indexeddb" | "memory" | "auto";

export function resolveStorageKind(
  requested: StorageKind | undefined,
  mounts: readonly { readonly type: string }[] | undefined,
): "opfs" | "indexeddb" | "memory" {
  if (requested === "opfs" || requested === "indexeddb" || requested === "memory") {
    return requested;
  }
  // An explicit workspace mount is persistent: IndexedDB, as `workspaces` issues it.
  if (requested === undefined && mounts?.some((spec) => spec.type === "diskfs")) {
    return "indexeddb";
  }
  if (requested === "auto") {
    if (typeof navigator !== "undefined" && typeof navigator.storage?.getDirectory === "function") {
      return "opfs";
    }
    if (typeof indexedDB !== "undefined") return "indexeddb";
  }
  return "memory";
}

/** A memory root has no workspace identity to derive from: it gets one random id for its
 * lifetime, shared by every lane (docs/host-abi.md). */
export function machineIdFor(
  explicit: string | undefined,
  storage: "opfs" | "indexeddb" | "memory",
): string | undefined {
  if (explicit !== undefined) return validateMachineId(explicit);
  if (storage !== "memory") return undefined;
  return crypto.randomUUID().replaceAll("-", "");
}

function mapKind(kind: VfsPathStat["kind"]): PathStat["kind"] {
  if (kind === "directory") return "dir";
  if (kind === "symlink") return "symlink";
  if (kind === "socket") return "socket";
  return "file";
}

export function toPublicPathStat(st: VfsPathStat): PathStat {
  return {
    kind: mapKind(st.kind),
    ino: Number(st.ino),
    nlink: Number(st.nlink),
    size: Number(st.size),
    atime: Number(st.atimeNs / 1_000_000n),
    mtime: Number(st.mtimeNs / 1_000_000n),
    ctime: Number(st.ctimeNs / 1_000_000n),
    mode: st.mode,
  };
}

export function normalizeError(err: unknown, storage: string): Error {
  if (err instanceof UnsupportedFormatError) {
    return new VfsError("UNSUPPORTED_FORMAT", storage, err.message, { cause: err });
  }
  if (err instanceof VfsError) return err;
  if (isVfsErrnoError(err) && err.errno === Errno.EBUSY) {
    return new VfsError("WORKSPACE_BUSY", storage, err.message, { cause: err });
  }
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * The state's error for a startup its ownership signal abandoned. The reason may be any value,
 * even one that throws on inspection, so it is carried unread as the cause.
 */
export function abandonedStartupError(reason: unknown): Error {
  return new Error("Filesystem startup was abandoned by its workspace ownership signal", {
    cause: reason,
  });
}

/** Failure reporting runs observers; a throw from one never replaces the failure it reports. */
export function reportFailure(report: () => void): void {
  try {
    report();
  } catch {
    // The observer's owner reports its own failure.
  }
}

/**
 * Anchor a host path at `/` without lexical `..` cancellation: the kernel resolves `..` after
 * following symlinks, as POSIX does.
 */
export function absolutePath(path: string): string {
  return path.startsWith("/") ? path : `/${path}`;
}

export function parentDirOf(path: string): string {
  const trimmed = path.replace(/\/+$/u, "");
  const idx = trimmed.lastIndexOf("/");
  if (idx <= 0) return "/";
  return trimmed.slice(0, idx);
}

export function createWatchHandle(
  readyPromise: Promise<void>,
  host: VfsWorkerHostClient,
  activeWatches: Set<() => void>,
  path: string,
  options: FilesystemWatchOptions,
): FilesystemWatchHandle {
  const norm = absolutePath(path);
  const recursive = options.recursive ?? true;
  let closed = false;
  let closeRemote: (() => Promise<void>) | undefined;
  let resolveClosed!: () => void;
  const closedPromise = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const finish = () => {
    if (closed) return;
    closed = true;
    activeWatches.delete(finish);
    if (closeRemote) void closeRemote().catch(() => {});
    options.onClose?.();
    resolveClosed();
  };
  activeWatches.add(finish);
  let seq = 1n;
  const deliver = (msg: HostWatchNotification) => {
    if (closed) return;
    const batch = watchBatchFor(msg, () => seq++);
    options.onBatch?.(batch);
    options.onEvent?.(batch);
    if (msg.kind === "closed") finish();
  };
  void readyPromise
    .then(async () => {
      if (closed) return;
      const handle = await host.watch(norm, recursive, deliver);
      if (closed) {
        await handle.close().catch(() => {});
        return;
      }
      closeRemote = handle.close;
    })
    .catch((err: unknown) => {
      if (closed) return;
      options.onError?.(err instanceof Error ? err : new Error(String(err)));
      finish();
    });
  return { closed: closedPromise, close: finish };
}

function watchBatchFor(msg: HostWatchNotification, nextSeq: () => bigint): WatchBatch {
  if (msg.kind === "overflow") return { kind: "overflow", events: [] };
  if (msg.kind === "closed") return { kind: "closed", events: [] };
  return {
    kind: "events",
    events: msg.events.map((e) => ({ type: e.type, id: nextSeq(), name: e.name })),
  };
}

export function createSocketScopeClient(host: VfsWorkerHostClient, scopeId: number) {
  let disposed = false;
  return {
    async asyncCall(operation: string, args: unknown[]): Promise<unknown> {
      if (operation === "bindSocketPath") {
        return host.scopeBindSocket(scopeId, String(args[1] ?? ""));
      }
      if (operation === "connectSocket") {
        return host.scopeConnectSocket(scopeId, String(args[1] ?? ""));
      }
      if (operation === "unbindSocket") {
        const binding = args[0];
        const bindingId =
          typeof binding === "object" && binding !== null && "node" in binding
            ? Number((binding as { node: unknown }).node)
            : 0;
        const unlink = Boolean(args[3]);
        return host.scopeUnbindSocket(scopeId, bindingId, unlink);
      }
      return { error: 58 };
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      void host.closeSocketScope(scopeId).catch(() => {});
    },
  };
}
