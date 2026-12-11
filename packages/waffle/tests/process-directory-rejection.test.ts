import { testReservations } from "./fixtures/shared-memory-platform.js";
import { afterEach, expect, test } from "bun:test";
import { BrowserProcessBroker } from "../browser/process-broker.js";
import { DescriptorTable } from "../core/descriptors.js";
import { createTestVfsIdentity as createFilesystemIdentity } from "./vfs-test-fs.js";
import {
  isVfsIdentityRevoked as isRevoked,
  revokeVfsIdentity as revokeFilesystem,
  type VfsIdentity,
} from "../vfs/runtime-bridge.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import { PipeEndpoint, PipeErrno } from "../proc/pipes.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { ProcessTable } from "../proc/table.js";
import { readExecCompletion } from "../proc/exec.js";
import { ProcessErrno } from "../proc/types.js";
import {
  ownerAttachmentPort,
  createWorkerProcessTransport,
  WorkerProcessClient,
  type WorkerProcessMessage,
} from "../proc/worker-client.js";
import { WorkerPipeHost } from "../proc/worker-pipes.js";
import { inProcessOwner, spawnableFilesystem } from "./owner-page-helpers.js";
import { reserveOwnerChild } from "./owner-harness.js";
import { SignalClaim } from "../proc/signals.js";
import { publishHostSpawn } from "../proc/owner/host-spawn.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

for (const rejection of ["external", "unknown-sender"] as const)
  test(`rejecting a foreign directory's exec with an admitted PID preserves the legitimate writer (${rejection})`, async () => {
    const identities = new ProcessIdentityAllocator(),
      table = new ProcessTable(identities),
      registry = new ExecutableRegistry();
    registry.register("fixture", {
      adapter: "fixture",
      module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
    });
    const descriptors = new DescriptorTable();
    cleanups.push(async () => {
      descriptors.dispose();
      reader?.close();
      await broker?.dispose();
    });
    const broker = new BrowserProcessBroker({
      reservations: testReservations(),
      identities,
      table,
      registry,
      processOwnerWorker: inProcessOwner().source,
      filesystem: spawnableFilesystem({
        connect() {
          throw new Error("unused");
        },
        revoke: revokeFilesystem,
        reap: revokeFilesystem,
        async quiesce() {},
      }),
      launch() {
        return { terminate() {} };
      },
    });
    const root = createWorkerProcessTransport({
      pid: identities.pid(),
      job: identities.job(),
      identity: identities.buffer,
    });
    const rootFilesystem = createFilesystemIdentity();
    root.data = { filesystem: rootFilesystem };
    await broker.adoptRuntimeRoot(root, { memory: [] });
    const host = new WorkerPipeHost({
      transport: root,
      registry: (
        root.data as { pipeRegistry: ConstructorParameters<typeof WorkerPipeHost>[0]["registry"] }
      ).pipeRegistry,
      notice: (handle) => ownerAttachmentPort(broker.processOwner(root.pid)).postPipe(handle),
      pipe: { capacity: 8, maxReaders: 8, maxWriters: 8 },
    });
    const pair = host.createPipe();
    const reader = pair[0];
    const fd = descriptors.open(pair[1], 1n, 1n);
    const client = new WorkerProcessClient({
      signalClaim: SignalClaim.MAIN,
      transport: root,
      descriptors,
      codec: host.codec(),
      postMessage() {},
      processOwner: broker.processOwner(root.pid),
    });
    const request = {
      executable: "fixture",
      argv: [],
      env: {},
      cwd: "/",
      job: -1,
      fds: [{ child: 1, parent: fd }],
    };
    const pid = await publishHostSpawn(client, client.pid, request);
    descriptors.close(fd);
    await broker.admitted(pid);
    const supervisor = await broker.ready();
    await supervisor.start(pid);
    const admitted = broker.transportFor(pid)!;
    const childFilesystem = (admitted.data as { filesystem: VfsIdentity }).filesystem;
    const writer = supervisor.get(pid)!.image.descriptors.get(1)!.resource as PipeEndpoint;
    const lifetime = new Int32Array(
      (admitted.resources[0] as { endpoint: { lifetime: SharedArrayBuffer } }).endpoint.lifetime,
    );
    expect(reader.tryRead([new Uint8Array(1)])).toBe(-PipeErrno.AGAIN);

    // A separate directory and allocator may reuse numeric PIDs; they confer no authority
    // over the runtime's admitted directory or its pipe publication rows.
    const foreignIdentities = new ProcessIdentityAllocator(),
      foreignDescriptors = new DescriptorTable();
    cleanups.push(() => {
      foreignDescriptors.dispose();
    });
    const foreignRoot = createWorkerProcessTransport({
      pid: foreignIdentities.pid(),
      job: foreignIdentities.job(),
      identity: foreignIdentities.buffer,
    });
    // The foreign directory's child reuses the admitted child's PID and claims an exec.
    const foreignChild = reserveOwnerChild(foreignRoot);
    expect(foreignChild.pid).toBe(pid);
    const foreignMessages: WorkerProcessMessage[] = [];
    const foreignClient = new WorkerProcessClient({
      transport: foreignChild,
      descriptors: foreignDescriptors,
      codec: host.codec(),
      postMessage(message) {
        foreignMessages.push(message);
      },
      // Exec holds nothing of its own: the page would mint the successor's identity.
      prepareExec: () => ({}),
      registerRevocation: () => () => {},
    });
    const completion = foreignClient.exec(pid, { ...request, fds: [] });
    const rejected = foreignMessages.shift()!;
    expect(rejected.operation).toBe("exec");
    if (rejection === "external") broker.rejectRuntimeMessage(rejected, client.pid);
    else await broker.runtimeMessage(rejected, client.pid + 1000);
    const deadline = Date.now() + 10_000;
    while (!readExecCompletion(completion) && Date.now() < deadline) await Bun.sleep(1);
    expect(readExecCompletion(completion)?.result).toBe(-ProcessErrno.SRCH);

    expect(isRevoked(rootFilesystem)).toBe(false);
    expect(isRevoked(childFilesystem)).toBe(false);
    expect(Atomics.load(lifetime, 0)).toBe(0);
    expect(reader.tryRead([new Uint8Array(1)])).toBe(-PipeErrno.AGAIN);
    expect(writer.tryWrite([new Uint8Array([68])])).toBe(1);
    const bytes = new Uint8Array(1);
    expect(reader.tryRead([bytes])).toBe(1);
    expect(bytes[0]).toBe(68);
  });
