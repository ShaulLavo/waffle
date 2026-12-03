import { Errno } from "../errno.js";
import type { MountInfo, SyncResult } from "../types.js";
import {
  REPLY_SEND_FAILED,
  type Entry,
  type EntryMetadata,
  type KernelWorkerRequest,
  type KernelWorkerResponse,
} from "./protocol.js";
import { splitVolumeRows } from "./volume-rows.js";

// Charge two bytes per UTF-16 code unit plus room for each entry's metadata and framing.
// An individual name, symlink target, or listed path fits by construction (NAME_MAX/PATH_MAX).
const REPLY_BUDGET = 256 * 1024;
const ENTRY_OVERHEAD = 128;
const SEND_ERROR = "Could not send filesystem worker reply";

export type PostReply = (message: KernelWorkerResponse, transfer?: Transferable[]) => void;

export interface HandledRequest {
  readonly response: KernelWorkerResponse;
  readonly transfer?: Transferable[];
  readonly onUndelivered?: () => void | Promise<void>;
}

export async function postPageReply(
  post: PostReply,
  request: KernelWorkerRequest,
  { response, transfer, onUndelivered }: HandledRequest,
): Promise<void> {
  try {
    postReply(post, request, response, transfer);
  } catch {
    await onUndelivered?.();
    // Keep the fallback small and cloneable even when the original send threw a clone error.
    try {
      post({
        id: request.id,
        ok: false,
        errno: Errno.EIO,
        code: REPLY_SEND_FAILED,
        message: SEND_ERROR,
      });
    } catch (cause) {
      throw new Error(SEND_ERROR, { cause });
    }
  }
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
  if (request.type === "listFiles") {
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
  if (request.type === "lookup") {
    const entry = reply.result as Entry | undefined;
    if (entry?.kind === "dir") {
      postPages(post, reply.id, entry.children, childBytes, (page) => ({
        ...entry,
        children: page.length === entry.children.size ? entry.children : new Map(page),
      }));
      return;
    }
  }
  if (
    request.type === "init" ||
    request.type === "mountList" ||
    request.type === "mountAdd" ||
    request.type === "mountBind" ||
    request.type === "mountRemove"
  ) {
    postVolumePages(post, reply.id, reply.result as readonly MountInfo[], mountBytes);
    return;
  }
  if (request.type === "sync") {
    postVolumePages(post, reply.id, reply.result as readonly SyncResult[], syncBytes);
    return;
  }
  post(reply, transfer);
}

function childBytes([name, entry]: [string, EntryMetadata]): number {
  return 2 * (name.length + (entry.kind === "symlink" ? entry.target.length : 0));
}

function mountBytes(mount: MountInfo): number {
  return mount.at.byteLength + 2 * (mount.id.length + (mount.volume?.length ?? 0));
}

function syncBytes(result: SyncResult): number {
  return "volume" in result ? 2 * result.volume.length : 0;
}

function postVolumePages<T extends MountInfo | SyncResult>(
  post: PostReply,
  id: number,
  rows: readonly T[],
  rowBytes: (row: T) => number,
): void {
  postPages(
    post,
    id,
    splitVolumeRows(rows),
    (part) => (typeof part === "string" ? 2 * part.length : rowBytes(part)),
    (page) => page,
  );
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
