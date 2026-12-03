import { Errno } from "../errno.js";
import type { MountInfo, SyncResult } from "../types.js";
import {
  REPLY_SEND_FAILED,
  type Entry,
  type EntryMetadata,
  type KernelWorkerRequest,
  type KernelWorkerResponse,
  type MountTableResult,
} from "./protocol.js";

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
  if (request.type === "init" || request.type === "mountList") {
    postPages(post, reply.id, reply.result as readonly MountInfo[], mountBytes, (page) => page);
    return;
  }
  if (
    request.type === "mountAdd" ||
    request.type === "mountBind" ||
    request.type === "mountRemove"
  ) {
    const { value, mounts } = reply.result as MountTableResult<MountInfo | undefined>;
    postPages(
      post,
      reply.id,
      mounts,
      mountBytes,
      (page) => ({ value, mounts: page }),
      value === undefined ? REPLY_BUDGET : REPLY_BUDGET - mountBytes(value) - ENTRY_OVERHEAD,
    );
    return;
  }
  if (request.type === "sync") {
    postPages(post, reply.id, reply.result as readonly SyncResult[], syncBytes, (page) => page);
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

function postPages<T>(
  post: PostReply,
  id: number,
  entries: Iterable<T>,
  entryBytes: (entry: T) => number,
  result: (page: T[]) => unknown,
  budget = REPLY_BUDGET,
): void {
  let page: T[] = [];
  let bytes = 0;
  for (const entry of entries) {
    const cost = ENTRY_OVERHEAD + entryBytes(entry);
    if (cost > budget) throw new RangeError("Filesystem reply entry exceeds the page limit");
    if (bytes + cost > budget) {
      post({ id, ok: true, more: true, result: result(page) });
      page = [];
      bytes = 0;
    }
    page.push(entry);
    bytes += cost;
  }
  post({ id, ok: true, result: result(page) });
}
