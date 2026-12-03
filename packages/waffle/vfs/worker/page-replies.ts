import { Errno } from "../errno.js";
import type {
  Entry,
  EntryMetadata,
  KernelWorkerRequest,
  KernelWorkerResponse,
} from "./protocol.js";

// Charge two bytes per UTF-16 code unit plus room for each entry's metadata and framing.
// An individual name, symlink target, or listed path fits by construction (NAME_MAX/PATH_MAX).
const DIRECTORY_REPLY_BUDGET = 256 * 1024;
const ENTRY_OVERHEAD = 128;
const SEND_ERROR = "Could not send filesystem worker reply";

type PostReply = (message: KernelWorkerResponse, transfer?: Transferable[]) => void;

export function postPageReply(
  post: PostReply,
  request: KernelWorkerRequest,
  reply: KernelWorkerResponse,
  transfer?: Transferable[],
): void {
  try {
    postReply(post, request, reply, transfer);
  } catch {
    // Keep the fallback small and cloneable even when the original send threw a clone error.
    try {
      post({ id: request.id, ok: false, errno: Errno.EIO, message: SEND_ERROR });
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
  if (reply.ok && request.type === "listFiles") {
    const paths = reply.result as readonly string[];
    postPages(
      post,
      reply.id,
      paths,
      (path) => path.length,
      (page) => page,
    );
    return;
  }
  if (reply.ok && request.type === "lookup") {
    const entry = reply.result as Entry | undefined;
    if (entry?.kind === "dir") {
      postPages(post, reply.id, entry.children, childTextLength, (page) => ({
        ...entry,
        children: page.length === entry.children.size ? entry.children : new Map(page),
      }));
      return;
    }
  }
  post(reply, transfer);
}

function childTextLength([name, entry]: [string, EntryMetadata]): number {
  return name.length + (entry.kind === "symlink" ? entry.target.length : 0);
}

function postPages<T>(
  post: PostReply,
  id: number,
  entries: Iterable<T>,
  textLength: (entry: T) => number,
  result: (page: T[]) => unknown,
): void {
  let page: T[] = [];
  let bytes = 0;
  for (const entry of entries) {
    const cost = ENTRY_OVERHEAD + 2 * textLength(entry);
    if (bytes + cost > DIRECTORY_REPLY_BUDGET) {
      post({ id, ok: true, more: true, result: result(page) });
      page = [];
      bytes = 0;
    }
    page.push(entry);
    bytes += cost;
  }
  post({ id, ok: true, result: result(page) });
}
