import { afterEach, beforeEach, expect, test, setDefaultTimeout } from "bun:test";
import { createRuntime, type ProcessService, type Runtime } from "../index.js";
import { type RuntimeProcessContext } from "../adapter/host.js";
import { DescriptorTable } from "../core/descriptors.js";
import { createWorkerProcessTransport, WorkerProcessClient } from "../proc/worker-client.js";
import type { VfsIdentity } from "../vfs/runtime-bridge.js";
import { createWorkerPipeCodec } from "../proc/worker-pipes.js";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

const emptyModule = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
let runtime: Runtime;
let tables: DescriptorTable[];
beforeEach(() => {
  tables = [];
  runtime = createRuntime({
    workers: { fs: new URL("../browser/fs-worker.ts", import.meta.url) },
    filesystem: { storage: "memory" },
  });
});
afterEach(async () => {
  await runtime.dispose();
  for (const table of tables) table.dispose();
});

/** A runtime root that spawns through the real broker, so children have admitted transports. */
async function spawnFromRoot(executable: string) {
  await runtime.filesystem.writeFile(executable, new Uint8Array());
  const service = await runtime.processes();
  const transport = createWorkerProcessTransport({
    pid: runtime.identities.pid(),
    job: runtime.identities.job(),
    identity: runtime.identities.buffer,
  });
  transport.data = { filesystem: runtime.filesystem.createIdentity() };
  await service.adoptRuntimeRoot(transport, { memory: [], output: () => {} });
  const descriptors = new DescriptorTable();
  tables.push(descriptors);
  const client = new WorkerProcessClient({
    transport,
    descriptors,
    codec: createWorkerPipeCodec(),
    processOwner: service.processOwner(transport.pid),
    postMessage() {},
  });
  const supervisor = await service.ready();
  const child = await client.spawnAsync(transport.pid, {
    executable,
    argv: [],
    env: {},
    cwd: "/",
    job: -1,
    fds: [],
  });
  await service.admitted(child);
  await supervisor.start(child);
  // The page mints the child's filesystem identity when it receives the launch.
  const childFilesystem = (service.transportFor(child)!.data as { filesystem: VfsIdentity })
    .filesystem;
  return { service, supervisor, childFilesystem };
}

test("a launcher pairs its live admitted context with a directory, and only that context", async () => {
  const seen: { context: RuntimeProcessContext; service: ProcessService }[] = [];
  runtime.registerAdapter("test", (context, service) => {
    seen.push({ context, service });
    return { terminate() {} };
  });
  runtime.registerProgram("/app", { adapter: "test", module: emptyModule, cooperative: true });
  const { childFilesystem } = await spawnFromRoot("/app");
  const { context, service } = seen[0]!;
  const scope = service.networkPathScope(context, 5);
  expect(scope.filesystem).toBe(childFilesystem);
  expect(scope.directory).toBe(5);
  expect(Object.isFrozen(scope)).toBe(true);
  expect(() => service.networkPathScope({ ...context, job: context.job + 1 }, 5)).toThrow(
    /does not match/,
  );
  expect(() => service.networkPathScope({ ...context, pid: 99_999 }, 5)).toThrow(/no admitted/);
  expect(() => service.networkPathScope(context, -1)).toThrow(TypeError);
  runtime.filesystem.revoke(childFilesystem);
  expect(() => service.networkPathScope(context, 5)).toThrow(/revoked/);
});

test("an exited context cannot be paired", async () => {
  const seen: { context: RuntimeProcessContext; service: ProcessService }[] = [];
  runtime.registerAdapter("test", (context, service) => {
    seen.push({ context, service });
    return { terminate() {} };
  });
  runtime.registerProgram("/app", { adapter: "test", module: emptyModule, cooperative: true });
  await spawnFromRoot("/app");
  const { context, service } = seen[0]!;
  context.exit(0);
  expect(() => service.networkPathScope(context, 5)).toThrow();
});
