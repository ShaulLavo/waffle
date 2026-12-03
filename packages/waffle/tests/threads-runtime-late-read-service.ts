import { isRevoked } from "../core/filesystem-section.ts";
import {
  VfsRuntimeClient,
  type VfsConnection as FilesystemConnection,
} from "../vfs/runtime-bridge.ts";
import { threadServiceCommand } from "../thread/service-worker.ts";
import type { ThreadServiceCommand } from "../thread/runtime-protocol.ts";

const delivered = Promise.withResolvers<void>();
const drain = Promise.withResolvers<void>();
let memory: WebAssembly.Memory;
let connection: FilesystemConnection;
const readAsync = VfsRuntimeClient.prototype.readAsync;
VfsRuntimeClient.prototype.readAsync = async function (handle, count, offset) {
  const result = await readAsync.call(this, handle, count, offset);
  self.postMessage({ kind: "fixture-read-completed" });
  await delivered.promise;
  return result;
};
async function command(data: ThreadServiceCommand) {
  if (data.kind === "thread-service") {
    memory = data.memory;
    connection = data.filesystem;
  }
  if (data.kind === "drain") {
    self.postMessage({ kind: "fixture-drain-requested", revoked: isRevoked(connection) });
    await drain.promise;
  }
  await threadServiceCommand(data);
  if (data.kind === "call")
    self.postMessage({ kind: "fixture-read-published", byte: new Uint8Array(memory.buffer)[256] });
}
self.onmessage = ({
  data,
}: MessageEvent<
  ThreadServiceCommand | { kind: "fixture-release-read" } | { kind: "fixture-release-drain" }
>) => {
  if (data.kind === "fixture-release-read") return delivered.resolve();
  if (data.kind === "fixture-release-drain") return drain.resolve();
  void command(data).catch((error: unknown) =>
    self.postMessage({ kind: "service-error", message: String(error) }),
  );
};
