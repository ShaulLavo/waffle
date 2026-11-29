import { GuestWatchTable } from "../../core/guest-watch.js";
import { FilesystemClient } from "../../fs/client.js";
import type { FilesystemConnection } from "../../fs/protocol.js";

export type WatchGuestRequest =
  | { connection: FilesystemConnection }
  | { write: number }
  | { touch: string }
  | { overflow: true };

let client: FilesystemClient;
let root: number;
let file: number;
let watches: GuestWatchTable;
let guestWatch: number;

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function run(request: WatchGuestRequest): unknown {
  if ("connection" in request) {
    client = new FilesystemClient(request.connection);
    root = client.preopen("/");
    const resolved = client.resolve(root, "parent/project/file");
    check(typeof resolved !== "number" && resolved.node !== undefined, "missing guest file");
    file = resolved.node;
    client.retain(file);
    watches = new GuestWatchTable(client.watches);
    guestWatch = watches.open(root, true);
    return;
  }
  if ("write" in request) {
    const bytes = new Uint8Array([1]);
    for (let index = 0; index < request.write; index++) {
      bytes[0] = index + 1;
      check(client.tryWrite(file, [bytes], 0) === 1, "guest direct write failed");
    }
    return;
  }
  if ("touch" in request) {
    const resolved = client.resolve(root, request.touch);
    check(typeof resolved !== "number" && resolved.node !== undefined, "missing guest path");
    check(client.setTimes(resolved.node, null, 1_000_000_000n) === 0, "guest touch failed");
    return;
  }
  const read = watches.read(guestWatch, 64);
  const end = watches.read(guestWatch, 64);
  return (
    read.kind === "records" &&
    read.records[0]?.[0] === 3 &&
    end.kind === "records" &&
    end.length === 0
  );
}

self.onmessage = ({ data }: MessageEvent<WatchGuestRequest>) => {
  try {
    self.postMessage({ value: run(data) });
  } catch (error) {
    self.postMessage({ error: String(error) });
  }
};
