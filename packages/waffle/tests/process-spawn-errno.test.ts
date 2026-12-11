import { outcomeWord } from "../proc/outcome.js";
import { afterEach, expect, test } from "bun:test";
import { DescriptorTable } from "../core/descriptors.js";
import { TestVfs } from "./vfs-test-fs.js";
import { FilesystemError } from "../core/filesystem.js";
import { ProcessABI, type ProcessService } from "../proc/abi.js";
import { createSignalState, SignalClaim } from "../proc/signals.js";
import { ProcessError } from "../proc/types.js";
import { allocateOwnerRequestArea, OWNER_DOORBELL_BYTES } from "../proc/owner/lane.js";
import type { WorkerProcessOwner } from "../proc/worker-client.js";

const request = { executable: "fixture", argv: [], env: {}, cwd: "/", job: 0, fds: [] };

/** A main-thread ABI over `service`, with the wake an owner spawn waits on. */
function spawningAbi(
  memory: WebAssembly.Memory,
  descriptors: DescriptorTable,
  service: ProcessService,
): ProcessABI {
  return new ProcessABI({
    processIdentity: { pid: 1, parentPid: 0 },
    memory,
    descriptors,
    fs: testFilesystem(),
    pid: 1,
    service,
    wake: new Int32Array(new SharedArrayBuffer(4)),
    signals: {
      interrupt: new Int32Array(new SharedArrayBuffer(4)),
      signalState: createSignalState(),
      requestedSignal: new Int32Array(new SharedArrayBuffer(4)),
      outcome: outcomeWord(),
    },
  });
}
for (const [name, error, errno] of [
  ["filesystem identity capacity", new FilesystemError(33), 6],
  ["filesystem capability capacity", new FilesystemError(51), 6],
  ["pipe enrollment capacity", new ProcessError(41, "full"), 6],
  ["allocation", new RangeError("allocation failed"), 48],
  ["bad descriptor", new ProcessError(8, "bad descriptor"), 8],
  ["retired caller", new ProcessError(71, "retired caller"), 71],
  ["collected job", new ProcessError(12, "collected job"), 12],
  ["bad request", new ProcessError(28, "bad request"), 28],
] as const)
  test(`spawn returns ${errno} instead of trapping on ${name}`, () => {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const descriptors = new DescriptorTable();
    const service = {
      requestSpawn() {
        throw error;
      },
    } as unknown as ProcessService;
    const abi = spawningAbi(memory, descriptors, service);
    const bytes = new TextEncoder().encode(JSON.stringify(request));
    new Uint8Array(memory.buffer).set(bytes, 64);
    try {
      expect(abi.imports.spawn!(64, bytes.length)).toBe(-errno);
    } finally {
      descriptors.dispose();
    }
  });

test("a service without a process owner refuses spawn with ENOSYS before reading the request", () => {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const descriptors = new DescriptorTable();
  // Only the liveness probe `spawn_error` makes; no `requestSpawn`.
  const abi = spawningAbi(memory, descriptors, { cwd: () => "/" } as unknown as ProcessService);
  const bytes = new TextEncoder().encode(JSON.stringify(request));
  new Uint8Array(memory.buffer).set(bytes, 64);
  try {
    expect(abi.imports.spawn!(64, bytes.length)).toBe(-52);
    const length = abi.imports.spawn_error!(0, 0, 0);
    expect(abi.imports.spawn_error!(0, 1024, length)).toBe(length);
    expect(new TextDecoder().decode(new Uint8Array(memory.buffer, 1024, length))).toContain(
      "spawn requires a process owner",
    );
    // A missing facility is reported before the request is validated.
    expect(abi.imports.spawn!(memory.buffer.byteLength - 4, 64)).toBe(-52);
  } finally {
    descriptors.dispose();
  }
});

test("other ABI calls preserve filesystem errno rather than remapping spawn capacity", () => {
  const descriptors = new DescriptorTable();
  const abi = new ProcessABI({
    processIdentity: { pid: 1, parentPid: 0 },
    memory: new WebAssembly.Memory({ initial: 1 }),
    descriptors,
    fs: testFilesystem(),
    pid: 1,
    service: {
      jobOf() {
        throw new FilesystemError(51);
      },
    } as unknown as ProcessService,
    signals: {
      interrupt: new Int32Array(new SharedArrayBuffer(4)),
      signalState: createSignalState(),
      requestedSignal: new Int32Array(new SharedArrayBuffer(4)),
      outcome: outcomeWord(),
    },
  });
  try {
    expect(abi.imports.job_of!(0)).toBe(-51);
  } finally {
    descriptors.dispose();
  }
});

for (const [name, error, errno] of [
  ["allocation during export", new RangeError("allocation failed"), 48],
  ["filesystem capability capacity", new FilesystemError(51), 6],
  ["pipe endpoint capacity", new ProcessError(41, "full"), 6],
] as const)
  test(`failed ${name} while describing publishes no owner request and reserves nothing`, async () => {
    const { WorkerProcessClient, createWorkerProcessTransport, workerProcessState } =
      await import("../proc/worker-client.js");
    const { directorySlots, directoryJobs } = await import("../proc/directory.js");
    const transport = createWorkerProcessTransport({ capacity: 2 });
    const state = workerProcessState(transport);
    const descriptors = new DescriptorTable();
    const fd = descriptors.open({ kind: "directory", handle: 1 }, 0n, 0n);
    let posted = 0;
    const owner = fakeOwner();
    const service = new WorkerProcessClient({
      signalClaim: SignalClaim.MAIN,
      transport,
      descriptors,
      codec: {
        export() {
          throw error;
        },
        import() {
          throw new Error("unused");
        },
        discard() {},
      },
      postMessage() {
        posted++;
      },
      processOwner: owner,
    });
    const memory = new WebAssembly.Memory({ initial: 1 });
    const abi = new ProcessABI({
      processIdentity: service.processIdentity,
      memory,
      descriptors,
      fs: testFilesystem(),
      pid: state.pid,
      service,
      signals: state.signals,
      wake: new Int32Array(new SharedArrayBuffer(4)),
    });
    const bytes = new TextEncoder().encode(
      JSON.stringify({ ...request, fds: [{ child: 3, parent: fd }] }),
    );
    new Uint8Array(memory.buffer).set(bytes, 64);
    try {
      expect(abi.imports.spawn!(64, bytes.length)).toBe(-errno);
      expect(posted).toBe(0);
      expect(publications(owner)).toBe(0);
      expect(directorySlots(transport.directory)).toEqual([state.slot]);
      expect(directoryJobs(transport.directory)).toEqual([state.jobSlot]);
    } finally {
      descriptors.dispose();
    }
  });

test("exec reports a revoked proxy thrown by the service as EIO instead of trapping", () => {
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  const memory = new WebAssembly.Memory({ initial: 1 });
  const descriptors = new DescriptorTable();
  const service = {
    cwd: () => "/",
    registerRevocation: () => () => {},
    exec() {
      throw revoked.proxy;
    },
  } as unknown as ProcessService;
  const abi = new ProcessABI({
    processIdentity: { pid: 1, parentPid: 0 },
    memory,
    descriptors,
    fs: testFilesystem(),
    pid: 1,
    service,
    wake: new Int32Array(new SharedArrayBuffer(4)),
    signals: {
      interrupt: new Int32Array(new SharedArrayBuffer(4)),
      signalState: createSignalState(),
      requestedSignal: new Int32Array(new SharedArrayBuffer(4)),
      outcome: outcomeWord(),
    },
  });
  const exec = { executable: "fixture", argv: [], env: {}, cwd: "/", fds: [] };
  const bytes = new TextEncoder().encode(JSON.stringify(exec));
  new Uint8Array(memory.buffer).set(bytes, 64);
  try {
    expect(abi.imports.exec!(64, bytes.length)).toBe(-29);
    const length = abi.imports.spawn_error!(0, 0, 0);
    expect(length).toBeGreaterThan(0);
    expect(abi.imports.spawn_error!(0, 1024, length)).toBe(length);
    expect(new TextDecoder().decode(new Uint8Array(memory.buffer, 1024, length))).toContain(
      "[object]",
    );
  } finally {
    descriptors.dispose();
  }
});

test("exhausted monotonic process identities are capacity rather than allocation", async () => {
  const { ProcessIdentityAllocator } = await import("../proc/identity.js");
  const identities = new ProcessIdentityAllocator();
  Atomics.store(new Int32Array(identities.buffer), 0, 0x7fffffff);
  expect(() => identities.pid()).toThrow(expect.objectContaining({ errno: 6 }));
});

for (const kind of ["exit", "worker signal", "process signal"] as const)
  test(`spawn preserves ${kind} control flow through both normalization boundaries`, async () => {
    const { WasiExit } = await import("../core/wasi.js");
    const { RuntimeWorkerSignal } = await import("../browser/worker.js");
    const { ProcessSignalExit } = await import("../proc/abi.js");
    const { WorkerProcessClient, createWorkerProcessTransport, workerProcessState } =
      await import("../proc/worker-client.js");
    let error;
    if (kind === "exit") error = new WasiExit(0);
    else if (kind === "worker signal") error = new RuntimeWorkerSignal(9);
    else error = new ProcessSignalExit(15);
    const transport = createWorkerProcessTransport(),
      state = workerProcessState(transport),
      descriptors = new DescriptorTable();
    const owner = fakeOwner();
    const service = new WorkerProcessClient({
      signalClaim: SignalClaim.MAIN,
      transport,
      descriptors,
      postMessage() {
        throw new Error("must not publish");
      },
      codec: {
        export() {},
        import() {
          throw new Error("unused");
        },
        discard() {},
      },
      processOwner: owner,
      describeSpawn() {
        throw error;
      },
    });
    const memory = new WebAssembly.Memory({ initial: 1 });
    const abi = new ProcessABI({
      processIdentity: service.processIdentity,
      memory,
      descriptors,
      fs: testFilesystem(),
      pid: state.pid,
      service,
      signals: state.signals,
      wake: new Int32Array(new SharedArrayBuffer(4)),
    });
    const bytes = new TextEncoder().encode(JSON.stringify(request));
    new Uint8Array(memory.buffer).set(bytes, 64);
    try {
      let caught: unknown;
      try {
        abi.imports.spawn!(64, bytes.length);
      } catch (value) {
        caught = value;
      }
      expect(caught).toBe(error);
      expect(publications(owner)).toBe(0);
    } finally {
      descriptors.dispose();
    }
  });

/** An owner channel nothing serves; its doorbell counts the spawns published on its lane. */
function fakeOwner(): WorkerProcessOwner {
  return {
    ...allocateOwnerRequestArea(),
    doorbell: new SharedArrayBuffer(OWNER_DOORBELL_BYTES),
    fault: new SharedArrayBuffer(4),
    attachments: {
      postMessage() {
        throw new Error("must not post a launch attachment");
      },
    },
  };
}

function publications(owner: WorkerProcessOwner): number {
  return Atomics.load(new Int32Array(owner.doorbell), 0);
}

const testFilesystems: TestVfs[] = [];
function testFilesystem(): TestVfs {
  const fs = new TestVfs();
  testFilesystems.push(fs);
  return fs;
}
afterEach(() => {
  for (const fs of testFilesystems.splice(0)) fs.close();
});
