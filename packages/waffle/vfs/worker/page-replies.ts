import { decodePathBytes } from "../../core/path-bytes.js";
import { WatchBatchKind } from "../../core/watch-batch-kind.js";
import { CorruptDiskError } from "../diskfs/format.js";
import { Errno, isVfsErrnoError } from "../errno.js";
import { WatchChangeKind, type MountInfo, type SyncResult, type WatchBatch } from "../types.js";
import {
  REPLY_SEND_FAILED,
  UnsupportedFormatError,
  type Entry,
  type EntryMetadata,
  type HostWatchNotification,
  KernelRequestType,
  type KernelWorkerInitResult,
  type KernelWorkerRequest,
  type KernelWorkerResponse,
} from "./protocol.js";
import { NodeKinds } from "../../core/node-kinds.js";

// Charge two bytes per UTF-16 code unit plus room for each entry's metadata and framing.
// An individual name, symlink target, or listed path fits by construction (NAME_MAX/PATH_MAX).
const REPLY_BUDGET = 256 * 1024;
const ENTRY_OVERHEAD = 128;
const SEND_ERROR = "Could not send filesystem worker reply";

export type PostReply = (message: KernelWorkerResponse, transfer?: Transferable[]) => void;

export interface HandledRequest {
  readonly response: KernelWorkerResponse;
  readonly transfer?: Transferable[];
  readonly settle?: (delivered: boolean) => void | Promise<void>;
}

function toHostWatchEvents(
  batch: WatchBatch,
  filterFile: string | undefined,
): HostWatchNotification["events"] | undefined {
  if (batch.kind !== "changes") return undefined;
  const matched =
    filterFile === undefined ? batch.changes : batch.changes.filter((ch) => ch.file === filterFile);
  if (matched.length === 0) return undefined;
  return matched.map((ch) => ({
    type:
      ch.kind === WatchChangeKind.CREATE ||
      ch.kind === WatchChangeKind.REMOVE ||
      ch.kind === WatchChangeKind.RENAME
        ? "rename"
        : "change",
    name: ch.path && ch.path.byteLength > 0 ? decodePathBytes(ch.path) : null,
  }));
}

/** The page notification for one engine batch: changes that pass the filter, or the gap overflow. */
export function toHostWatchNotification(
  watchId: number,
  batch: WatchBatch,
  filterFile: string | undefined,
): HostWatchNotification | undefined {
  if (batch.kind === "gap")
    return { type: "watch-event", watchId, kind: WatchBatchKind.overflow, events: [] };
  const events = toHostWatchEvents(batch, filterFile);
  return events && { type: "watch-event", watchId, kind: WatchBatchKind.events, events };
}

export function closedHostWatchNotification(watchId: number): HostWatchNotification {
  return { type: "watch-event", watchId, kind: WatchBatchKind.closed, events: [] };
}

export function okResponse(
  id: number,
  result?: unknown,
  onUndelivered?: () => void | Promise<void>,
): HandledRequest {
  const response = { id, ok: true, result } as const;
  if (!onUndelivered) return { response };
  return { response, settle: (delivered) => (delivered ? undefined : onUndelivered()) };
}

export async function deliverHandledRequest(
  handled: HandledRequest,
  deliver: ((handled: HandledRequest) => Promise<void>) | undefined,
): Promise<void> {
  let settled = false;
  const settleOnce = async (delivered: boolean): Promise<void> => {
    if (settled || !handled.settle) return;
    settled = true;
    await handled.settle(delivered);
  };
  if (!deliver) {
    await settleOnce(true);
    return;
  }
  try {
    await deliver(handled.settle ? { ...handled, settle: settleOnce } : handled);
  } catch (err) {
    await settleOnce(false).catch(() => {});
    throw err;
  }
}

export function reportPageReplyFailure(error: unknown): void {
  // Surface a failed fallback through Worker.onerror, which fences all pending calls.
  queueMicrotask(() => {
    throw error;
  });
}

export function formatErrorResponse(
  id: number,
  err: unknown,
): Extract<KernelWorkerResponse, { ok: false }> {
  if (
    err instanceof UnsupportedFormatError ||
    (err instanceof CorruptDiskError && err.code === "UNSUPPORTED_FORMAT")
  ) {
    return { id, ok: false, code: err.code, message: err.message };
  }
  if (isVfsErrnoError(err)) {
    return { id, ok: false, errno: err.errno, message: err.message };
  }
  return { id, ok: false, message: err instanceof Error ? err.message : String(err) };
}

export async function postPageReply(
  post: PostReply,
  request: KernelWorkerRequest,
  { response, transfer, settle }: HandledRequest,
): Promise<void> {
  try {
    postReply(post, request, response, transfer);
  } catch {
    await settle?.(false);
    // Keep the fallback small and cloneable even when the original send threw a clone error.
    try {
      post({
        id: request.id,
        ok: false,
        errno: Errno.EIO,
        code: REPLY_SEND_FAILED,
        ...(response.ok ? { succeeded: true as const } : {}),
        message: SEND_ERROR,
      });
    } catch (cause) {
      throw new Error(SEND_ERROR, { cause });
    }
    return;
  }
  if (settle) await settle(true);
}

function postReply(
  post: PostReply,
  request: KernelWorkerRequest,
  reply: KernelWorkerResponse,
  transfer?: Transferable[],
): void {
  if (!reply.ok) {
    post(reply, transfer);
    return;
  }
  if (request.type === KernelRequestType.LIST_FILES) {
    const paths = reply.result as readonly string[];
    postPages(
      post,
      reply.id,
      paths,
      (path) => 2 * path.length,
      (page) => page,
    );
    return;
  }
  if (request.type === KernelRequestType.LOOKUP) {
    const entry = reply.result as Entry | undefined;
    if (entry?.kind === "dir") {
      postPages(post, reply.id, entry.children, childBytes, (page) => ({
        ...entry,
        children: page.length === entry.children.size ? entry.children : new Map(page),
      }));
      return;
    }
  }
  if (request.type === KernelRequestType.INIT) {
    const { value, mounts } = reply.result as KernelWorkerInitResult;
    postPages(post, reply.id, mounts, mountBytes, (page) => ({ value, mounts: page }));
    return;
  }
  if (
    request.type === KernelRequestType.MOUNT_LIST ||
    request.type === KernelRequestType.MOUNT_ADD ||
    request.type === KernelRequestType.MOUNT_BIND ||
    request.type === KernelRequestType.MOUNT_REMOVE
  ) {
    postPages(post, reply.id, reply.result as readonly MountInfo[], mountBytes, (page) => page);
    return;
  }
  if (request.type === KernelRequestType.SYNC) {
    postPages(post, reply.id, reply.result as readonly SyncResult[], syncBytes, (page) => page);
    return;
  }
  post(reply, transfer);
}

function childBytes([name, entry]: [string, EntryMetadata]): number {
  return 2 * (name.length + (entry.kind === NodeKinds.SYMLINK ? entry.target.length : 0));
}

function mountBytes(mount: MountInfo): number {
  return mount.at.byteLength + 2 * (mount.id.length + (mount.volume?.length ?? 0));
}

function syncBytes(result: SyncResult): number {
  return "volume" in result ? 2 * result.volume.length : 0;
}

function postPages<T>(
  post: PostReply,
  id: number,
  entries: Iterable<T>,
  entryBytes: (entry: T) => number,
  result: (page: T[]) => unknown,
): void {
  let page: T[] = [];
  let bytes = 0;
  for (const entry of entries) {
    const cost = ENTRY_OVERHEAD + entryBytes(entry);
    if (cost > REPLY_BUDGET) throw new RangeError("Filesystem reply entry exceeds the page limit");
    if (bytes + cost > REPLY_BUDGET) {
      post({ id, ok: true, more: true, result: result(page) });
      page = [];
      bytes = 0;
    }
    page.push(entry);
    bytes += cost;
  }
  post({ id, ok: true, result: result(page) });
}
