import { BrowserProcessBroker } from "../browser/process-broker.js";
import { bytes, declareSharedMemoryPlatform } from "../memory/index.js";
import { createRuntime, type Runtime } from "../runtime.js";
import type { DescriptorTable } from "../core/descriptors.js";
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  type WorkerProcessMessage,
} from "../proc/worker-client.js";
import { createWorkerPipeCodec } from "../proc/worker-pipes.js";

type ProcessFilesystem = ConstructorParameters<typeof BrowserProcessBroker>[0]["filesystem"];

export function createThreadRuntime(
  local: boolean,
  errors: string[],
  fixture?: { workerURL: string | URL; connect(filesystem: ProcessFilesystem): void },
) {
  return createRuntime({
    sharedMemory: declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(3 * 1024 ** 3),
      counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
    }),
    workers: {
      fs:
        fixture?.workerURL ??
        (local ? new URL("../browser/fs-worker.ts", import.meta.url) : "/fs-worker.js"),
    },
    filesystem: {
      storage: "memory",
    },
    processHost: (options) => {
      fixture?.connect(options.filesystem);
      return new BrowserProcessBroker({
        ...options,
        onError: (error) => errors.push(String(error)),
      });
    },
  });
}

/**
 * Adopts a runtime root whose client lets children inherit pipe descriptors from `descriptors`
 * (the parent keeps its fd, so later spawns can inherit it again) and disposes them on stop. Spawn notices queue in `notices` until the caller forwards them to `runtimeMessage`.
 */
export async function adoptPipeRuntimeRoot(runtime: Runtime, descriptors: DescriptorTable) {
  const service = await runtime.processes();
  const supervisor = await service.ready();
  const root = createWorkerProcessTransport({
    pid: runtime.identities.pid(),
    job: runtime.identities.job(),
    identity: runtime.identities.buffer,
    capacity: 8,
  });
  root.data = { filesystem: runtime.filesystem.createIdentity() };
  const notices: WorkerProcessMessage[] = [];
  const client = new WorkerProcessClient({
    transport: root,
    descriptors,
    codec: createWorkerPipeCodec(),
    postMessage: (message) => notices.push(message),
    prepareSpawn: () => ({ data: { filesystem: runtime.filesystem.createIdentity() } }),
  });
  await service.adoptRuntimeRoot(root, { memory: [], stop: () => descriptors.dispose() });
  return { service, supervisor, root, client, notices };
}
