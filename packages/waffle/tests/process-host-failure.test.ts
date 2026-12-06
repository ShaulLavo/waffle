import { testReservations } from "./fixtures/shared-memory-platform.js";
import { startFixtureChild } from "./fixtures/browser-process-child.js";
import { spawnableFilesystem } from "./owner-page-helpers.js";
import {
  onAbandonedTest,
  realGlobalWorker,
  swapGlobalWorker,
  useGlobalWorkerRestore,
} from "./helpers/test-worker.js";
import { expect, test } from "bun:test";
import { BrowserProcessBroker } from "../browser/process-broker.js";
import { DescriptorTable } from "../core/descriptors.js";
import {
  connectTestVfsPair as connectFilesystemIdentity,
  createTestVfsIdentity as createFilesystemIdentity,
} from "./vfs-test-fs.js";
import { revokeVfsIdentity as revokeFilesystem } from "../vfs/runtime-bridge.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { ProcessTable } from "../proc/table.js";
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  workerProcessState,
  type WorkerProcessMessage,
} from "../proc/worker-client.js";
import { WorkerPipeHost } from "../proc/worker-pipes.js";
import { controlLoad } from "../proc/control.js";
import type { ProcessContext } from "../proc/types.js";

// A hang cap only. The worker stays blocked in a host call that SIGKILL does not wake, so the
// broker waits its bounded 1 s for the guest to unwind before terminate().
async function bounded<T>(pending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("host failure did not settle")), 10_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

useGlobalWorkerRestore();

test("host callback failure confirms and physically closes a worker blocked in NetHost.call without an ACK", async () => {
  const workers: Worker[] = [],
    ports: MessagePort[] = [];
  let closed!: () => void, received!: () => void;
  const physicalClose = new Promise<void>((resolve) => {
    closed = resolve;
  });
  const hostFailure = new Promise<void>((resolve) => {
    received = resolve;
  });
  let reaps = 0,
    cleanups = 0;
  let request: unknown;
  class ObservedWorker extends realGlobalWorker {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      workers.push(this);
      this.addEventListener("close", () => closed());
    }
  }
  const identities = new ProcessIdentityAllocator(),
    table = new ProcessTable(identities),
    registry = new ExecutableRegistry();
  const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
  registry.register("fixture", { adapter: "fixture", module });
  function failHostMessage(message: unknown, context: ProcessContext) {
    request = message;
    try {
      // An embedding host handler can throw before answering even a valid request.
      throw new TypeError("embedding host handler failed");
    } catch (error) {
      context.fail(error);
    }
    received();
  }
  const broker = new BrowserProcessBroker({
    reservations: testReservations(),
    identities,
    table,
    registry,
    filesystem: spawnableFilesystem({
      connect(identity) {
        const { client, server } = connectFilesystemIdentity(identity);
        ports.push(client.port, server.port);
        return client;
      },
      revoke: revokeFilesystem,
      reap() {
        reaps++;
      },
      async quiesce() {},
    }),
    launch(context) {
      return broker.launchWorker(context, {
        worker: new URL("./fixtures/host-failure-worker.ts", import.meta.url).href,
        request: { module, args: [], env: {} },
        onMessage: failHostMessage,
        cleanup() {
          cleanups++;
        },
      });
    },
  });
  const root = createWorkerProcessTransport({
    pid: identities.pid(),
    job: identities.job(),
    identity: identities.buffer,
  });
  root.data = { filesystem: createFilesystemIdentity() };
  const descriptors = new DescriptorTable(),
    messages: WorkerProcessMessage[] = [];
  const host = new WorkerPipeHost({
    transport: root,
    postMessage: (message) => messages.push(message),
  });
  const client = new WorkerProcessClient({
    transport: root,
    descriptors,
    codec: host.codec(),
    postMessage: (message) => messages.push(message),
  });
  const restoreWorker = swapGlobalWorker(ObservedWorker);
  const disarm = onAbandonedTest(async () => {
    restoreWorker();
    descriptors.dispose();
    await Promise.all(workers.map((worker) => worker.terminate()));
    for (const port of ports) port.close();
  });
  try {
    await broker.adoptRuntimeRoot(root, { memory: [] });
    const { pid, supervisor } = await startFixtureChild({ broker, parent: client, messages });
    const transport = broker.transportFor(pid)!;
    await bounded(hostFailure);
    expect(request).toMatchObject({
      type: "net",
      req: { type: "tcp-listen", port: 3137, host: "127.0.0.1" },
    });
    const result = await bounded(supervisor.waitForExit(client.pid, pid));
    expect(result).toEqual({ kind: "exited", code: 126, status: 126 });
    await bounded(physicalClose);
    expect(cleanups).toBe(1);
    expect(reaps).toBe(0);
    expect(controlLoad(workerProcessState(transport).confirmed, 0)).toBe(1);
  } finally {
    try {
      descriptors.dispose();
      await broker.dispose();
      await Promise.all(workers.map((worker) => worker.terminate()));
    } finally {
      for (const port of ports) port.close();
      restoreWorker();
      disarm();
    }
  }
});
