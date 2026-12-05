import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { createRuntime } from "@waffle-os/runtime";
import { serveTestFiles } from "./assets-server.ts";
import { qualifyPython } from "./qualification.ts";
import { installNodeWorkers, liveNodeWorkers, stopNodeWorkers } from "./node-worker-host.ts";

// The public Node root locates this package's generated Node worker modules.
const nodeRoot = new URL(".", import.meta.resolve("@waffle-os/runtime"));
const server = await serveTestFiles(fileURLToPath(new URL("..", import.meta.url)));
installNodeWorkers();
const runtime = createRuntime({
  workers: { fs: new URL("browser/fs-worker.js", nodeRoot) },
  filesystem: { storage: "memory" },
});
try {
  const result = await qualifyPython(runtime, {
    workerUrl: new URL("browser/preview1-worker.js", nodeRoot),
    wasmUrl: new URL("/assets/python.wasm", server.origin),
    payloadUrl: new URL("/assets/python-stdlib.json", server.origin),
  });
  console.log(JSON.stringify({ engine: "Node", node: process.version, result }));
} finally {
  await runtime.dispose();
  await stopNodeWorkers();
  await server.close();
}
assert.equal(runtime.disposed, true);
assert.equal(liveNodeWorkers(), 0);
console.log(
  JSON.stringify({ cleanup: { runtimeDisposed: true, liveNodeWorkers: 0, serverClosed: true } }),
);
