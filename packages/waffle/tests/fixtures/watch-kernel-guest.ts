import { FilesystemError, type FileHandle } from "../../core/filesystem.js";
import { VfsRuntimeClient, type VfsConnection } from "../../vfs/runtime-bridge.js";
import { VfsOwnerLostError } from "../../vfs/transport/lane-layout.js";

const ECANCELED = 11;

/** A guest process driving its lane's watches synchronously, as a WASI guest Worker does. */
export type WatchGuestRequest =
  | { readonly op: "open"; readonly path: string; readonly recursive?: boolean }
  | { readonly op: "read"; readonly id: number }
  | { readonly op: "close"; readonly id: number }
  | { readonly op: "write"; readonly path: string; readonly byte: number }
  /** Block until the lane's watch word moves from `from` (or `timeout` ms pass). */
  | { readonly op: "wait"; readonly from: number; readonly timeout: number }
  | { readonly op: "seq" };

export type WatchGuestReply =
  | { readonly ok: true; readonly value?: unknown }
  | { readonly ok: false; readonly errno: number };

export interface WatchGuestBatch {
  readonly kind: "events" | "overflow" | "closed";
  readonly events: readonly { readonly type: string; readonly name: string | null }[];
}

let fs: VfsRuntimeClient | undefined;
const handles = new Map<string, FileHandle>();

function handle(client: VfsRuntimeClient, path: string): FileHandle {
  const known = handles.get(path);
  if (known !== undefined) return known;
  const root = client.preopen("/");
  if (path === "/") return root;
  const resolved = client.resolve(root, path.slice(1), true);
  if (typeof resolved === "number") throw new FilesystemError(resolved);
  if (resolved.node === undefined) throw new FilesystemError(44);
  client.retain(resolved.node);
  handles.set(path, resolved.node);
  return resolved.node;
}

function run(client: VfsRuntimeClient, request: WatchGuestRequest): unknown {
  const cells = client.watches.cells;
  switch (request.op) {
    case "open":
      return client.watches.open(handle(client, request.path), request.recursive ?? false, 0);
    case "read": {
      const batch = client.watches.read(request.id);
      return {
        kind: batch.kind,
        events: batch.events.map((event) => ({ type: event.type, name: event.name })),
      } satisfies WatchGuestBatch;
    }
    case "close":
      return client.watches.close(request.id);
    case "write":
      return client.writeFile(request.path, new Uint8Array([request.byte]));
    case "wait":
      Atomics.wait(cells, 3, request.from, request.timeout);
      return Atomics.load(cells, 3);
    case "seq":
      return Atomics.load(cells, 3);
  }
}

/** A revoked or reaped lane reports owner loss; a guest sees that as ECANCELED. */
function failureErrno(error: unknown): number {
  if (error instanceof FilesystemError) return error.errno;
  if (error instanceof VfsOwnerLostError) return ECANCELED;
  throw error;
}

globalThis.onmessage = ({
  data,
}: MessageEvent<
  WatchGuestRequest | { readonly op: "connect"; readonly connection: VfsConnection }
>) => {
  if (data.op === "connect") {
    fs = new VfsRuntimeClient(data.connection);
    globalThis.postMessage({ ok: true } satisfies WatchGuestReply);
    return;
  }
  if (!fs) throw new Error("watch guest is not connected");
  let reply: WatchGuestReply;
  try {
    reply = { ok: true, value: run(fs, data) };
  } catch (error) {
    reply = { ok: false, errno: failureErrno(error) };
  }
  globalThis.postMessage(reply);
};
