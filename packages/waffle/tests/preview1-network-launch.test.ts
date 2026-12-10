import { connectTestVfsIdentity, createTestVfsIdentity } from "./vfs-test-fs.js";
import { reapVfsIdentity, revokeVfsIdentity, waitForVfsQuiescence } from "../vfs/runtime-bridge.js";
import { afterEach, expect, test } from "bun:test";
import { Worker as NodeWorker } from "node:worker_threads";
import { BrowserProcessBroker } from "../browser/process-broker.js";
import { createPreview1Network } from "../browser/preview1-network.js";
import { createRuntimeNetwork } from "../browser/net/runtime.js";
import { createRuntimeTerminalCodec } from "../browser/runtime-terminals.js";
import { RIGHTS_ALL } from "../core/rights.js";
import { DescriptorTable } from "../core/descriptors.js";
import { testReservations } from "./fixtures/shared-memory-platform.js";
import { SharedMemoryLedger, declareSharedMemoryPlatform, bytes } from "../memory/reservations.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { ProcessTable } from "../proc/table.js";
import { createWorkerProcessTransport, WorkerProcessClient } from "../proc/worker-client.js";
import { inProcessOwner, spawnableFilesystem } from "./owner-page-helpers.js";
import type { RuntimeWorkerRequest, RuntimeWorkerMessage } from "../browser/worker.js";
import { nodeWorkerTransfers } from "./fixtures/node-worker-transfers.js";
import { socketModule, scriptedSocket } from "./preview1-socket-support.js";
import {
  onAbandonedTest,
  swapGlobalWorker,
  useGlobalWorkerRestore,
} from "./helpers/test-worker.js";
import { SignalClaim } from "../proc/signals.js";
import { publishHostSpawn } from "../proc/owner/host-spawn.js";
import { spawnBlocking, startChild } from "./support/spawn.js";

useGlobalWorkerRestore(afterEach);

function launchReservations(bounded: boolean) {
  if (!bounded) return testReservations();
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(96 * 1024 ** 2),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
  });
  return new SharedMemoryLedger(platform).openRuntime(platform);
}

const startError = { post: "EIO", link: "EIO", "host-call": "ENOEXEC", budget: "ENOMEM" };
type LaunchCase = false | "post" | "link" | "host-call" | "budget" | "shutdown-epipe";

function launchModuleName(caseName: LaunchCase): string {
  if (caseName === "link") return "preview1-socket-unknown.wat";
  if (caseName === "shutdown-epipe") return "preview1-socket-epipe.wat";
  return "preview1-socket.wat";
}

function isStartupFailure(caseName: LaunchCase): caseName is keyof typeof startError {
  return caseName !== false && caseName !== "shutdown-epipe";
}

for (const failure of [false, "shutdown-epipe", "post", "link", "host-call", "budget"] as const)
  test(`broker-owned generic launch transfers only cloneable socket data, startup failure=${failure}`, async () => {
    const workers: NodeWorker[] = [];
    const lanes: ReturnType<typeof connectTestVfsIdentity>[] = [];
    const requests: RuntimeWorkerRequest[] = [];
    const diagnostics: unknown[] = [];
    const output: Uint8Array[] = [];
    const networkOwner = await createRuntimeNetwork(() => {});
    const stream = scriptedSocket(false, true);
    let connects = 0;
    const network = await createPreview1Network(
      { network: async () => networkOwner.network },
      {
        sockets: [{ fd: 3, socket: { connect: { host: "echo.example", port: 4321 } } }],
        egress: {
          connect: async () => {
            connects++;
            return stream.stream;
          },
        },
      },
    );
    if (!network) throw Error("socket launch missing");
    let releases = 0;
    const owned = {
      connection: network.connection,
      dispose() {
        releases++;
        network.dispose();
      },
    };
    const reservations = launchReservations(failure === "budget");

    const identities = new ProcessIdentityAllocator();
    const table = new ProcessTable(identities);
    const registry = new ExecutableRegistry();
    const module = await socketModule(launchModuleName(failure));
    registry.register("socket", { module, adapter: "preview1" });
    class EmbeddingWorker {
      onmessage: ((event: { data: RuntimeWorkerMessage }) => void) | null = null;
      onerror: ((event: { preventDefault(): void; message: string; error: Error }) => void) | null =
        null;
      private readonly native =
        failure === "host-call"
          ? new NodeWorker(new URL("./fixtures/preview1-socket-worker.ts", import.meta.url))
          : new NodeWorker(
              `
          const { parentPort } = require("node:worker_threads");
          (async () => {
            const { nodeWorkerTransfers } = await import(${JSON.stringify(new URL("./fixtures/node-worker-transfers.ts", import.meta.url).href)});
            globalThis.crossOriginIsolated = true;
            globalThis.postMessage = (message, transfer) => parentPort.postMessage(message, nodeWorkerTransfers(transfer));
            await import(${JSON.stringify(new URL("../browser/preview1-worker.ts", import.meta.url).href)});
            parentPort.on("message", data => void globalThis.onmessage({ data }));
          })().catch(error => { throw error; });
        `,
              { eval: true },
            );
      constructor() {
        workers.push(this.native);
        this.native.on("message", (data) => this.onmessage?.({ data }));
        this.native.on("error", (reason) => {
          const error = reason instanceof Error ? reason : new Error(String(reason));
          this.onerror?.({ preventDefault() {}, error, message: error.message });
        });
      }
      postMessage(request: RuntimeWorkerRequest, transfer: Transferable[]) {
        requests.push(request);
        if (failure === "post") throw Error("fixture postMessage failure");
        const message = failure === "host-call" ? { request, hostCallFd: 3 } : request;
        this.native.postMessage(message, nodeWorkerTransfers(transfer));
      }
      terminate() {
        return this.native.terminate();
      }
    }
    const broker = new BrowserProcessBroker({
      reservations,
      identities,
      table,
      registry,
      onError: (error) => diagnostics.push(error),
      // The owner stays out of the swapped Worker constructor's counts.
      processOwnerWorker: inProcessOwner().source,
      filesystem: spawnableFilesystem({
        connect(identity, park) {
          const lane = connectTestVfsIdentity(identity, "tmpfs", undefined, park?.sab);
          lanes.push(lane);
          return lane.client;
        },
        revoke: revokeVfsIdentity,
        reap: reapVfsIdentity,
        quiesce: waitForVfsQuiescence,
      }),
      launch: (context) =>
        broker.launchWorker(context, {
          worker: "generic",
          network: owned,
          request: { module, args: [], env: {} },
        }),
    });
    const root = createWorkerProcessTransport({
      pid: identities.pid(),
      job: identities.job(),
      identity: identities.buffer,
      capacity: 3,
    });
    const rootFilesystem = createTestVfsIdentity();
    lanes.push(connectTestVfsIdentity(rootFilesystem));
    root.data = { filesystem: rootFilesystem };
    const descriptors = new DescriptorTable();
    descriptors.openAt(
      1,
      {
        kind: "terminal",
        read: () => 0,
        write: () => 0,
        readiness: () => ({ readable: true, writable: true, hangup: false }),
      },
      RIGHTS_ALL,
      0n,
    );
    const unavailable = (): never => {
      throw Error("fixture has no descriptor transfers");
    };
    const codec = createRuntimeTerminalCodec({
      descriptors,
      fallback: { export: unavailable, import: unavailable, discard: unavailable },
    });
    const restoreWorker = swapGlobalWorker(EmbeddingWorker);
    const disarm = onAbandonedTest(async () => {
      restoreWorker();
      await Promise.all(workers.map((worker) => worker.terminate()));
      network.dispose();
      await networkOwner.dispose();
      descriptors.dispose();
      lanes.forEach((lane) => lane.dispose());
      reservations.dispose();
    });
    try {
      await broker.adoptRuntimeRoot(root, { memory: [], output: (_fd, data) => output.push(data) });
      const parent = new WorkerProcessClient({
        signalClaim: SignalClaim.MAIN,
        transport: root,
        descriptors,
        codec,
        processOwner: broker.processOwner(root.pid),
        postMessage() {},
      });
      const service = await broker.ready();
      const pid = await publishHostSpawn(parent, parent.pid, {
        executable: "socket",
        argv: [],
        env: {},
        cwd: "/",
        job: -1,
        fds: [{ parent: 1, child: 1 }],
      });
      await broker.admitted(pid);
      await service.start(pid);
      const result = await service.waitForExit(root.pid, pid);
      const failed = isStartupFailure(failure);
      expect(result).toMatchObject(
        failed ? { kind: "start-failed", error: startError[failure] } : { kind: "exited", code: 0 },
      );
      if (failure === "budget") {
        expect(requests).toEqual([]);
        expect(workers).toEqual([]);
        expect(connects).toBe(0);
      } else {
        expect(Object.keys(requests[0]!.network!).sort()).toEqual(["port", "ring", "sockets"]);
      }
      expect(releases).toBe(1);
      if (failure === "host-call") expect(connects).toBe(0);
      if (failure === false) expect(Buffer.concat(output).toString()).toBe("waffle echo\n");
      if (failure === "shutdown-epipe") expect(Buffer.concat(output).toString()).toBe("epipe-ok\n");
      if (!failed) expect(diagnostics).toEqual([]);
    } finally {
      await broker.dispose();
      await Promise.all(workers.map((worker) => worker.terminate()));
      network.dispose();
      await networkOwner.dispose();
      descriptors.dispose();
      lanes.forEach((lane) => lane.dispose());
      reservations.dispose();
      restoreWorker();
      disarm();
    }
  });

test("socket inheritance is rejected before process admission or worker export", async () => {
  const { ProcessSupervisor } = await import("../proc/supervisor.js");
  const descriptions = new DescriptorTable();
  descriptions.openAt(
    3,
    {
      kind: "socket",
      read: () => 0,
      write: () => 0,
      readiness: () => ({ readable: true, writable: true, hangup: false }),
    },
    RIGHTS_ALL,
    0n,
  );
  const registry = new ExecutableRegistry();
  const supervisor = new ProcessSupervisor({
    registry,
    launch: () => {
      throw Error("must not launch");
    },
  });
  const parentPid = supervisor.createRoot({ descriptors: descriptions });
  const request = {
    executable: "/socket",
    argv: [],
    env: {},
    cwd: "/",
    job: -1,
    fds: [{ parent: 3, child: 3 }],
  };
  const transport = createWorkerProcessTransport({ pid: 1, job: 1, capacity: 2 });
  const unavailable = (): never => {
    throw Error("must not export a socket");
  };
  const client = new WorkerProcessClient({
    transport,
    descriptors: descriptions,
    codec: { export: unavailable, import: unavailable, discard: unavailable },
    postMessage: unavailable,
  });
  try {
    expect(() => startChild(supervisor, parentPid, request)).toThrow(
      expect.objectContaining({ errno: 58 }),
    );
    expect(() => spawnBlocking(client, 1, request)).toThrow(expect.objectContaining({ errno: 58 }));
  } finally {
    supervisor.dispose();
    descriptions.dispose();
  }
});
