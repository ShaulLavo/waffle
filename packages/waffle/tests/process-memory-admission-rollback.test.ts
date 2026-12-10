import {
  OWNER_BODY_MAX_BYTES,
  OWNER_DOORBELL_BYTES,
  OWNER_LANE_BYTES,
} from "../proc/owner/lane.js";
import { TTY_TABLE_BYTES } from "../proc/tty/table.js";
import { groupLinkProgram } from "./fixtures/group-link-program.js";
import { expect, test } from "bun:test";
import { BrowserProcessBroker } from "../browser/process-broker.js";
import { createTestVfsIdentity as createFilesystemIdentity } from "./vfs-test-fs.js";
import {
  bytes,
  declareSharedMemoryPlatform,
  pages,
  SharedMemoryAdmissionError,
  SharedMemoryLedger,
} from "../memory/reservations.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { ProcessTable } from "../proc/table.js";
import { PipePublicationRegistry } from "../proc/pipes.js";
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.js";
import { noRootRecord } from "./fixtures/unused-process-filesystem.js";

const controlQuota = 64 * 1024 ** 2;
const registryBytes = 1_056_784;

function fixture(budgetBytes: number) {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(budgetBytes),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  });
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform);
  const identities = new ProcessIdentityAllocator();
  const table = new ProcessTable(identities);
  const errors: unknown[] = [];
  const broker = new BrowserProcessBroker({
    reservations,
    identities,
    table,
    registry: new ExecutableRegistry(),
    memoryGroups: { maximumPages: 2 },
    filesystem: {
      serveKernelEndpoints: () => Promise.resolve(),
      initProcessCwd: noRootRecord,
      connect() {
        throw new Error("No filesystem connection is used before launch");
      },
      revoke() {},
      reap() {},
      async quiesce() {},
    },
    launch() {
      throw new Error("No process is launched by admission");
    },
    onError: (error) => errors.push(error),
  });
  const root = createWorkerProcessTransport({
    pid: identities.pid(),
    job: identities.job(),
    identity: identities.buffer,
  });
  root.data = { filesystem: createFilesystemIdentity() };
  return {
    reservations,
    broker,
    root,
    errors,
    async dispose() {
      try {
        await broker.dispose();
      } finally {
        reservations.dispose();
      }
    },
  };
}

test("registry budget refusal leaves an external root unpublished and its bootstrap untouched", async () => {
  const f = fixture(controlQuota + 2 * 65_536);
  const originalData = f.root.data;
  let stops = 0;
  try {
    await expect(
      f.broker.adoptRuntimeRoot(f.root, {
        memory: [{ kind: "private", maximumPages: pages(1), origin: "defined" }],
        stop() {
          stops++;
        },
      }),
    ).rejects.toBeInstanceOf(SharedMemoryAdmissionError);
    expect(f.broker.transportFor(f.root.pid) === undefined).toBe(true);
    expect(f.root.data === originalData).toBe(true);
    expect(
      f.reservations
        .snapshot()
        .holders.filter((holder) => ["guest-memory", "guest-control"].includes(holder.label)),
    ).toEqual([]);
    const supervisor = await f.broker.ready();
    expect(supervisor.get(f.root.pid)).toBeUndefined();
    await expect(f.broker.dispose()).resolves.toBeUndefined();
    expect(stops).toBe(0);
    expect(f.errors).toEqual([]);
  } finally {
    await f.dispose();
  }
});

test("a rejected duplicate adoption preserves the admitted root's bootstrap and stop owner", async () => {
  const f = fixture(256 * 1024 ** 2);
  let originalStops = 0;
  let refusedStops = 0;
  try {
    await f.broker.adoptRuntimeRoot(f.root, {
      memory: [],
      stop() {
        originalStops++;
      },
    });
    const originalData = f.root.data;
    await expect(
      f.broker.adoptRuntimeRoot(f.root, {
        memory: [],
        stop() {
          refusedStops++;
        },
      }),
    ).rejects.toThrow("already has a controller");
    expect(f.root.data === originalData).toBe(true);
    expect(f.broker.transportFor(f.root.pid)).toBe(f.root);
    const supervisor = await f.broker.ready();
    expect(supervisor.get(f.root.pid)).toBeDefined();
    await f.broker.dispose();
    expect(originalStops).toBe(1);
    expect(refusedStops).toBe(0);
    expect(f.errors).toEqual([]);
  } finally {
    await f.dispose();
  }
});

test("group reply refusal aborts the unlaunched member while retaining its pooled backing charge", async () => {
  // The process owner's fault word and doorbell are charged for the broker's life; the root
  // image's request area (its lane and its body region at the region's maximum) at adoption.
  const ownerFault = 4;
  const ownerArea = OWNER_DOORBELL_BYTES + OWNER_LANE_BYTES + OWNER_BODY_MAX_BYTES;
  const budget =
    controlQuota +
    8 +
    ownerFault +
    ownerArea +
    TTY_TABLE_BYTES +
    registryBytes +
    2 * 65_536 +
    16_400;
  const f = fixture(budget);
  try {
    await f.broker.adoptRuntimeRoot(f.root, { memory: [], stop() {} });
    const program = await groupLinkProgram();
    expect(() => f.broker.admitRootMemoryGroup(f.root.pid, program)).toThrow(
      SharedMemoryAdmissionError,
    );
    expect(f.broker.memoryGroups()).toEqual([]);
    const snapshot = f.reservations.snapshot();
    expect(snapshot.reservedBytes).toBe(budget);
    expect(snapshot.availableBytes).toBe(0);
    expect(snapshot.awaitingReleaseBytes).toBe(2 * 65_536);
    expect(snapshot.debtBytes).toBe(0);
    expect(snapshot.holders.find((holder) => holder.label === "memory-group")).toMatchObject({
      declaredBytes: 2 * 65_536,
      scope: "pooled",
      state: "awaiting-collection",
    });
    await expect(f.broker.dispose()).resolves.toBeUndefined();
    expect(f.errors).toEqual([]);
  } finally {
    await f.dispose().catch(() => {});
  }
});

function attachRegistry(f: ReturnType<typeof fixture>, capacity: number) {
  const registry = new PipePublicationRegistry({
    processCapacity: capacity,
    cellsPerProcess: 1,
    maxCells: capacity,
    allocate: (initial, maximum) =>
      f.reservations.buffer("pipe-registry", {
        kind: "growable-buffer",
        initial: bytes(initial),
        maximum: bytes(maximum),
      }),
  });
  registry.registerProcess(2);
  const data = { filesystem: createFilesystemIdentity(), pipeRegistry: registry.handle() };
  f.root.data = data;
  return { registry, data };
}

test("a full attached registry is preserved when a new root cannot register", async () => {
  const f = fixture(256 * 1024 ** 2);
  const { registry, data: originalData } = attachRegistry(f, 1);
  try {
    await expect(f.broker.adoptRuntimeRoot(f.root, { memory: [] })).rejects.toThrow(
      "pipe process registry is full",
    );
    expect(f.broker.transportFor(f.root.pid) === undefined).toBe(true);
    expect(f.root.data === originalData).toBe(true);
    expect(registry.processCount).toBe(1);
    expect(registry.isRevoked(2)).toBe(false);
    const supervisor = await f.broker.ready();
    expect(supervisor.get(f.root.pid)).toBeUndefined();
    expect(f.errors).toEqual([]);
  } finally {
    await f.dispose();
  }
});

test("supervisor refusal preserves an existing process without publishing a new root transport", async () => {
  const f = fixture(256 * 1024 ** 2);
  const supervisor = await f.broker.ready();
  const state = workerProcessState(f.root);
  supervisor.createRoot({ pid: state.pid, job: state.job, observation: f.root, ...state.signals });
  const existing = supervisor.get(f.root.pid);
  const { registry, data: originalData } = attachRegistry(f, 2);
  try {
    await expect(f.broker.adoptRuntimeRoot(f.root, { memory: [] })).rejects.toThrow();
    expect(f.broker.transportFor(f.root.pid) === undefined).toBe(true);
    expect(f.root.data === originalData).toBe(true);
    expect(supervisor.get(f.root.pid) === existing).toBe(true);
    expect(registry.processCount).toBe(1);
    expect(registry.isRevoked(2)).toBe(false);
    expect(registry.isRevoked(f.root.pid)).toBe(true);
    expect(f.errors).toEqual([]);
  } finally {
    supervisor.dispose();
    await f.dispose();
  }
});
