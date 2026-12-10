import { OWNER_BODY_MAX_BYTES, OWNER_LANE_BYTES } from "../proc/owner/lane.js";
import { OwnerPageType } from "../proc/owner/message-types.ts";
import { PARK_LANE_BYTES } from "../core/control/park-lane.js";
import { connectTestVfsIdentity, createTestVfsIdentity } from "./vfs-test-fs.js";
import { reapVfsIdentity, revokeVfsIdentity, waitForVfsQuiescence } from "../vfs/runtime-bridge.js";
import { groupLinkProgram } from "./fixtures/group-link-program.js";
import { pieCore } from "./fixtures/memory-group-pie.js";
import { adoptLinkPlan, prepareLinkPlan, type SharedLinkPlan } from "../link/index.js";
import {
  SharedMemoryLedger,
  SharedMemoryAdmissionError,
  declareSharedMemoryPlatform,
  bytes,
  pages,
  type ProcessPlan,
  type RuntimeReservations,
} from "../memory/reservations.js";
import { testReservations } from "./fixtures/shared-memory-platform.js";
import { CONTROL_GRANT_STATE_BYTES } from "../memory/control.js";
import {
  attachOwner,
  onlyAdoptedRootLane,
  ownerWorker,
  spawnableFilesystem,
  spawnFromRoot,
} from "./owner-page-helpers.js";
import { nodeWorkerTransfers } from "./fixtures/node-worker-transfers.js";
import { afterEach, expect, test } from "bun:test";
import { Worker as NodeWorker } from "node:worker_threads";
import { BrowserProcessBroker, type WorkerLaunchOptions } from "../browser/process-broker.js";
import type { ProcessStartStep } from "../browser/process-start.js";
import { createWorkerMemorySampler } from "../browser/worker/memory.js";
import type { ProcessContext } from "../proc/types.js";
import type { RuntimeWorkerRequest, RuntimeWorkerMessage } from "../browser/worker.js";
import { DescriptorTable } from "../core/descriptors.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { claimOutcome, markStarted, outcomeWord } from "../proc/outcome.js";
import { WorkerImage } from "../browser/process-broker/worker-image.js";
import { ReadyWorkerPool } from "../browser/process-broker/worker-pool.js";
import { initializeBootstrapClaim } from "../core/control/bootstrap-claim.ts";
import { collectGarbage } from "./collect-garbage.ts";
import { ProcessTable } from "../proc/table.js";
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  workerProcessDirectoryId,
  type WorkerProcessMessage,
} from "../proc/worker-client.js";
import { memoryObservationGuest } from "./fixtures/memory-observation-guest.js";
import {
  onAbandonedTest,
  realGlobalWorker,
  swapGlobalWorker,
  useGlobalWorkerRestore,
} from "./helpers/test-worker.js";
import { interceptEventHandler } from "./fixtures/event-handler-property.js";

useGlobalWorkerRestore(afterEach);

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) throw Error("memory observation timeout");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/**
 * Route the owner Worker's messages through `filter` before the page's handler. The page sets
 * `onmessage`; this keeps that handler on the instance and delivers through a listener.
 */
function interceptOwnerMessages(
  owner: Worker,
  filter: (data: { readonly type: string }, deliver: () => void) => void,
): void {
  let handler: ((event: MessageEvent) => void) | null = null;
  interceptEventHandler(owner, "onmessage", {
    get: () => handler,
    set: (next: ((event: MessageEvent) => void) | null) => {
      handler = next;
    },
  });
  owner.addEventListener("message", (event) =>
    filter(event.data as { readonly type: string }, () => handler?.(event)),
  );
}

async function terminateNativeWorkers(workers: readonly { native?: NodeWorker }[]): Promise<void> {
  await Promise.all(workers.map((worker) => worker.native?.terminate()));
}

async function fixture(
  real: boolean,
  stopping: Promise<void> = Promise.resolve(),
  rootRetired?: () => void,
  reservations: RuntimeReservations = testReservations(),
  launchOptions: Pick<WorkerLaunchOptions, "memoryGroup" | "memories"> & {
    module?: WebAssembly.Module;
    linkPlan?: import("../link/index.js").SharedLinkPlan;
    inheritGroup?: boolean;
    /** Holds an asynchronous launcher before it reaches launchWorker, like an embedder's. */
    launchGate?: () => Promise<void> | undefined;
    /** Fails the next Worker's construction or its start request's post. */
    failWorker?: () => "construct" | "publish" | undefined;
    /** Sees every owner-to-page message before the page; `deliver` hands it on. */
    ownerMessages?: (data: { readonly type: string }, deliver: () => void) => void;
    /** Records the page's release of each process's filesystem lanes. */
    releaseLanes?: (identity: { readonly contextKey: number }, unmapped: boolean) => void;
    /** Runs just before the broker launches `context`'s Worker. */
    beforeLaunch?: (context: ProcessContext) => void;
  } = {},
  /** Delays the trusted close event after terminate() resolves, like a lock-based exit proof. */
  closeGate?: Promise<void>,
) {
  const workers: EmbeddingWorker[] = [];
  const owners: Worker[] = [];
  const connections: ReturnType<typeof connectTestVfsIdentity>[] = [];

  const errors: unknown[] = [];
  const { launchGate, failWorker, ownerMessages, releaseLanes, beforeLaunch, ...workerOptions } =
    launchOptions;
  class EmbeddingWorker {
    onmessage: ((event: { data: RuntimeWorkerMessage }) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    request?: RuntimeWorkerRequest;
    native?: NodeWorker;
    stopped?: Promise<void>;
    private readonly closeListeners = new Set<(event: Event) => void>();
    constructor() {
      if (failWorker?.() === "construct") throw new Error("Worker construction failed");
      workers.push(this);
    }
    addEventListener(type: string, listener: (event: Event) => void) {
      if (type === "close") this.closeListeners.add(listener);
    }
    removeEventListener(type: string, listener: (event: Event) => void) {
      if (type === "close") this.closeListeners.delete(listener);
    }
    postMessage(request: RuntimeWorkerRequest, transfer: Transferable[]) {
      if (failWorker?.() === "publish") throw new Error("start request post failed");
      this.request = request;
      if (!real) return;
      const defaultEntry = new URL("./fixtures/generic-memory-node-worker.ts", import.meta.url);
      const entry = process.env.WAFFLE_MEMORY_WORKER_ENTRY;
      this.native = new NodeWorker(entry ? new URL(entry) : defaultEntry);
      this.native.on("message", (data) => this.onmessage?.({ data }));
      this.native.on("error", (error) => errors.push(error));
      this.native.postMessage(request, nodeWorkerTransfers(transfer));
    }
    terminate() {
      if (!this.request) return Promise.resolve();
      const close = () => {
        for (const listener of Array.from(this.closeListeners))
          listener({ isTrusted: true } as Event);
      };
      return (this.stopped ??= stopping.then(async () => {
        await this.native?.terminate();
        if (closeGate) void closeGate.then(close);
        else close();
      }));
    }
  }
  const identities = new ProcessIdentityAllocator(),
    table = new ProcessTable(identities),
    registry = new ExecutableRegistry();
  const module = launchOptions.module ?? memoryObservationGuest();
  registry.register("fixture", { module, adapter: "preview1" });
  const launch = (context: ProcessContext) => {
    beforeLaunch?.(context);
    return broker.launchWorker<
      RuntimeWorkerRequest & {
        readonly linkPlan?: SharedLinkPlan;
        readonly worker?: Readonly<Record<string, unknown>>;
      }
    >(context, {
      ...workerOptions,
      worker: "generic",
      memoryGroup: launchOptions.inheritGroup
        ? (broker.memoryGroupOf(context.parentPid) ?? "new")
        : launchOptions.memoryGroup,
      request: {
        module,
        args: context.request.argv,
        env: {},
        linkPlan: launchOptions.linkPlan,
        worker: context.request.worker,
      },
    });
  };
  const broker = new BrowserProcessBroker({
    reservations,
    memoryGroups: { maximumPages: 64, stackBytes: 65_536 },
    identities,
    table,
    registry,
    onError: (error) => errors.push(error),
    processOwnerWorker: () => {
      const owner = ownerWorker(realGlobalWorker)();
      owners.push(owner);
      if (ownerMessages) interceptOwnerMessages(owner, ownerMessages);
      return owner;
    },
    filesystem: spawnableFilesystem({
      connect(identity, park) {
        const connection = connectTestVfsIdentity(identity, "tmpfs", undefined, park?.sab);
        connections.push(connection);
        return connection.client;
      },
      revoke: revokeVfsIdentity,
      reap: reapVfsIdentity,
      quiesce: waitForVfsQuiescence,
      ...(releaseLanes ? { releaseLanes, exposeProcess() {} } : {}),
    }),
    launch: (context) => {
      const gate = launchGate?.();
      return gate ? gate.then(() => launch(context)) : launch(context);
    },
  });
  const root = createWorkerProcessTransport({
    pid: identities.pid(),
    job: identities.job(),
    identity: identities.buffer,
    capacity: 3,
  });
  const rootFilesystem = createTestVfsIdentity();
  root.data = { filesystem: rootFilesystem };
  connections.push(connectTestVfsIdentity(rootFilesystem));
  const descriptors = new DescriptorTable(),
    notices: WorkerProcessMessage[] = [];
  const parent = new WorkerProcessClient({
    transport: root,
    descriptors,
    codec: {
      export() {
        throw Error("no bindings");
      },
      import() {
        throw Error("no bindings");
      },
      discard() {},
    },
    postMessage: (message) => {
      notices.push(message);
    },
  });
  let restoreWorker = () => {};
  const disarm = onAbandonedTest(async () => {
    restoreWorker();
    for (const owner of owners) owner.terminate();
    await terminateNativeWorkers(workers);
    for (const connection of connections) connection.dispose();
    descriptors.dispose();
  });
  const dispose = async () => {
    try {
      await broker.dispose().catch((error) => errors.push(error));
    } finally {
      await terminateNativeWorkers(workers);
      for (const connection of connections) connection.dispose();
      descriptors.dispose();
      restoreWorker();
      disarm();
    }
  };
  restoreWorker = swapGlobalWorker(EmbeddingWorker);
  try {
    await broker.adoptRuntimeRoot(root, { memory: [], retired: rootRetired });
    attachOwner(broker, parent);
    const supervisor = await broker.ready();
    let handled = 0;
    const spawn = async () => {
      const pid = await spawnFromRoot(broker, parent);
      for (; handled < notices.length; handled++)
        await broker.runtimeMessage(notices[handled]!, parent.pid);
      return pid;
    };
    const pid = await spawn();
    return { broker, supervisor, workers, errors, root, pid, dispose, parent, spawn };
  } catch (error) {
    await dispose();
    throw error;
  }
}

test("broker launches create only requested workers and disposal stops every child", async () => {
  const f = await fixture(false);
  try {
    await Bun.sleep(10);
    expect(f.workers).toHaveLength(1);
    await f.spawn();
    await Bun.sleep(10);
    expect(f.workers).toHaveLength(2);
    expect(f.workers.every((worker) => worker.request !== undefined)).toBe(true);
    expect(f.workers[0]).not.toBe(f.workers[1]);
    await f.broker.dispose();
    expect(f.workers.every((worker) => worker.stopped !== undefined)).toBe(true);
    await Bun.sleep(10);
    expect(f.workers).toHaveLength(2);
    expect(f.errors).toEqual([]);
  } finally {
    await f.dispose();
  }
});

test("child bootstrap receives its root's charged registry even without inherited metadata", async () => {
  const f = await fixture(false);
  try {
    const child = f.workers.find((worker) => worker.request)?.request?.runtimeProcess;
    const rootData = f.root.data;
    const childData = child?.data;
    if (!rootData || typeof rootData !== "object" || !("pipeRegistry" in rootData))
      throw new Error("missing charged root registry");
    if (!childData || typeof childData !== "object" || !("pipeRegistry" in childData))
      throw new Error("missing charged child registry");
    // The published handle also carries the child image's bootstrap claim.
    const { bootstrapClaim, ...registry } = childData.pipeRegistry as {
      bootstrapClaim?: SharedArrayBuffer;
    };
    expect(registry).toEqual(rootData.pipeRegistry as object);
    expect(bootstrapClaim).toBe(child!.bootstrapClaim!);
  } finally {
    await f.dispose();
  }
});

test("shipped generic Worker samples allocation/growth while blocked and retains it until physical stop", async () => {
  const stop = Promise.withResolvers<void>();
  const f = await fixture(true, stop.promise);
  try {
    await until(() => f.broker.workerMemory()[0]?.bytes === 65536);
    expect(f.broker.workerMemory()[0]).toMatchObject({
      pid: f.pid,
      parentPid: f.root.pid,
      rootPid: f.root.pid,
      directory: workerProcessDirectoryId(f.root),
    });
    await until(() => f.broker.workerMemory()[0]?.bytes === 196608);
    await f.broker.kill(f.pid, 9);
    await f.supervisor.waitForExit(f.root.pid, f.pid);
    expect(f.broker.workerMemory()[0]?.bytes).toBe(196608);
    stop.resolve();
    await until(() => f.broker.workerMemory().length === 0);
    expect(f.errors).toEqual([]);
  } finally {
    stop.resolve();
    await f.dispose();
  }
});

test("unknown samples and failed physical stops retain the captured observation", async () => {
  const stop = Promise.withResolvers<void>();
  const f = await fixture(false, stop.promise);
  try {
    const before = f.broker.workerMemory()[0]!;
    expect(before.bytes).toBeNull();
    const worker = f.workers.find((worker) => worker.request)!;
    Atomics.store(new BigInt64Array(worker.request!.memoryObservation!), 0, 131072n);
    worker.onmessage?.({ data: { type: "exit", code: 0 } });
    await f.supervisor.waitForExit(f.root.pid, f.pid);
    expect(f.broker.workerMemory()[0]?.bytes).toBe(131072);
    stop.reject(Error("physical stop failed"));
    await until(() => f.errors.length > 0);
    await expect(f.broker.dispose()).rejects.toThrow();
    expect(f.broker.workerMemory()[0]).toEqual({ ...before, bytes: 131072 });
  } finally {
    stop.resolve();
    await f.dispose();
  }
});

test("a worker row stays until the exit proof releases the reservation it holds", async () => {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(6 * 1024 ** 3),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  });
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform);
  const proof = Promise.withResolvers<void>();
  const f = await fixture(true, Promise.resolve(), undefined, reservations, {}, proof.promise);
  const guestControls = () =>
    reservations
      .snapshot()
      .holders.filter((holder) => holder.label === "guest-control" && holder.state === "live");
  try {
    await until(() => f.broker.workerMemory()[0]?.bytes === 196608);
    const live = guestControls().length;
    expect(live).toBeGreaterThan(0);
    await f.broker.kill(f.pid, 9);
    await f.supervisor.waitForExit(f.root.pid, f.pid);
    await Promise.all(f.workers.map((worker) => worker.stopped));
    // terminate() has resolved, but the exit proof has not arrived: the row is still the only
    // signal that the process's reservation is held.
    await Bun.sleep(20);
    expect(f.broker.workerMemory().some((sample) => sample.pid === f.pid)).toBe(true);
    expect(guestControls()).toHaveLength(live);
    proof.resolve();
    await until(() => !f.broker.workerMemory().some((sample) => sample.pid === f.pid));
    expect(guestControls()).toHaveLength(live - 1);
    expect(f.errors).toEqual([]);
  } finally {
    proof.resolve();
    await f.dispose();
  }
});

test("a worker whose exit proof never arrives leaves no observation after disposal", async () => {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(6 * 1024 ** 3),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  });
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform);
  const never = Promise.withResolvers<void>();
  const f = await fixture(true, Promise.resolve(), undefined, reservations, {}, never.promise);
  try {
    await until(() => f.broker.workerMemory()[0]?.bytes === 196608);
    await f.broker.kill(f.pid, 9);
    await f.supervisor.waitForExit(f.root.pid, f.pid);
    await Promise.all(f.workers.map((worker) => worker.stopped));
    await Bun.sleep(20);
    expect(f.broker.workerMemory().some((sample) => sample.pid === f.pid)).toBe(true);
    await f.broker.dispose();
    expect(f.broker.workerMemory()).toEqual([]);
  } finally {
    await f.dispose();
  }
});

test("a collected directory slot cannot attribute a late old sample to its replacement", async () => {
  const stop = Promise.withResolvers<void>();
  const f = await fixture(false, stop.promise);
  try {
    const old = f.workers.find((worker) => worker.request)!;
    const request = old.request!;
    old.onmessage?.({ data: { type: "exit", code: 0 } });
    await f.supervisor.waitForExit(f.root.pid, f.pid);
    const job = f.parent.jobOf(f.pid);
    expect(f.parent.waitJob(f.root.pid, job)?.status).toBe(0);
    stop.resolve();
    await until(() => !f.broker.workerMemory().some((sample) => sample.pid === f.pid));
    const nextPid = await f.spawn();
    const next = f.workers.find(
      (worker) => worker.request?.runtimeProcess?.pid === nextPid,
    )!.request!;
    expect(next.runtimeProcess!.slot).toBe(request.runtimeProcess!.slot);
    expect(next.memoryObservation).not.toBe(request.memoryObservation);
    Atomics.store(new BigInt64Array(request.memoryObservation!), 0, 262144n);
    expect(f.broker.workerMemory().find((sample) => sample.pid === f.pid)).toBeUndefined();
    expect(f.broker.workerMemory().find((sample) => sample.pid === nextPid)?.bytes).toBeNull();
  } finally {
    stop.resolve();
    await f.dispose();
  }
});

test("failed physical stop must not retire retained controller ancestry", async () => {
  const stop = Promise.withResolvers<void>();
  let rootRetired = 0;
  const f = await fixture(false, stop.promise, () => {
    rootRetired++;
  });
  let retired = 0,
    independentRetired = 0,
    independentStopped = 0;
  f.broker.reserveRoot(
    {},
    {
      stop() {
        independentStopped++;
      },
      retired() {
        independentRetired++;
      },
    },
  );
  f.broker.registerController(f.pid, {
    retired() {
      retired++;
    },
  });
  try {
    const worker = f.workers.find((worker) => worker.request)!;
    worker.onmessage?.({ data: { type: "exit", code: 0 } });
    await f.supervisor.waitForExit(f.root.pid, f.pid);
    stop.reject(Error("r703 physical stop failure"));
    await until(() => f.errors.length > 0);
    expect(retired).toBe(0);
    await expect(f.broker.dispose()).rejects.toThrow();
    console.log(JSON.stringify({ retainedRows: f.broker.workerMemory().length, retired }));
    expect(f.broker.workerMemory()).toHaveLength(1);
    expect(retired).toBe(0);
    expect(rootRetired).toBe(0);
    expect(independentStopped).toBe(1);
    expect(independentRetired).toBe(1);
  } finally {
    stop.resolve();
    await f.dispose();
  }
});

test("disposal retires successful independent controllers but retains a failed controller", async () => {
  const f = await fixture(false);
  let failedRetired = 0,
    successfulRetired = 0,
    successfulStopped = 0;
  f.broker.reserveRoot(
    {},
    {
      stop() {
        throw Error("independent controller stop failed");
      },
      retired() {
        failedRetired++;
      },
    },
  );
  f.broker.reserveRoot(
    {},
    {
      stop() {
        successfulStopped++;
      },
      retired() {
        successfulRetired++;
      },
    },
  );
  try {
    await expect(f.broker.dispose()).rejects.toThrow();
    expect(failedRetired).toBe(0);
    expect(successfulStopped).toBe(1);
    expect(successfulRetired).toBe(1);
  } finally {
    await f.dispose();
  }
});

test("bounded declarations run the real guest and keep its reservation until physical stop", async () => {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(6 * 1024 ** 3),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  });
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform);
  const stopped = Promise.withResolvers<void>();
  const f = await fixture(true, stopped.promise, undefined, reservations);
  try {
    await until(() => f.broker.workerMemory()[0]?.bytes === 196608);
    const before = reservations.snapshot().reservedBytes;
    expect(before).toBeGreaterThanOrEqual(67_108_864 + 8 * 65_536);
    await f.broker.kill(f.pid, 9);
    await f.supervisor.waitForExit(f.root.pid, f.pid);
    expect(reservations.snapshot().reservedBytes).toBe(before);
    stopped.resolve();
    // The owner Worker reports the image dropped in its own turn, which may come after the
    // physical stop: wait for both before reading the exact bytes.
    await until(
      () => f.broker.workerMemory().length === 0 && onlyAdoptedRootLane(f.broker, f.root.pid),
    );
    // The physical stop also returns the process's control grant state, park lane, and its
    // request area (the lane and the body region charged at its maximum), which went only to its
    // stopped Workers.
    expect(reservations.snapshot().reservedBytes).toBe(
      before -
        8 * 65_536 -
        64 * 1024 * 1024 -
        CONTROL_GRANT_STATE_BYTES -
        PARK_LANE_BYTES -
        OWNER_LANE_BYTES -
        OWNER_BODY_MAX_BYTES +
        reservations.snapshot().debtBytes,
    );
    expect(f.errors).toEqual([]);
  } finally {
    stopped.resolve();
    await f.dispose();
  }
});

test("actual supervisor returns ENOMEM before allocating a child group or Worker", async () => {
  // The adopted root's 64 MiB control quota fits; the child's does not.
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(96 * 1024 ** 2),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  });
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform);
  const f = await fixture(false, Promise.resolve(), undefined, reservations);
  try {
    const result = await f.supervisor.waitForExit(f.root.pid, f.pid);
    expect(result).toMatchObject({ kind: "start-failed", error: "ENOMEM", code: 12 });
    expect(f.workers).toHaveLength(0);
    expect(f.broker.workerMemory()).toHaveLength(0);
    expect(f.broker.memoryGroups()).toHaveLength(0);
    expect(
      f.errors.some((error) => error instanceof SharedMemoryAdmissionError && error.errno === 48),
    ).toBe(true);
  } finally {
    await f.dispose();
  }
});

test("a filesystem-connected launch under a tight bounded budget reserves no request headroom", async () => {
  // The root's and the child's 64 MiB control quotas and the small guest fit; another 64 MiB of
  // request-arena headroom on top, which nothing ever built, would not.
  const budgetBytes = 160 * 1024 ** 2;
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(budgetBytes),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  });
  const page = new SharedMemoryLedger(platform).openRuntime(platform);
  const admitted: ProcessPlan[] = [];
  const headroom: string[][] = [];
  const reservations: RuntimeReservations = {
    ...page,
    admit(plan) {
      const ticket = page.admit(plan);
      admitted.push(plan);
      headroom.push(
        page
          .snapshot()
          .holders.filter((holder) => holder.label === "headroom")
          .map((holder) => holder.shape.kind),
      );
      return ticket;
    },
  };
  const f = await fixture(false, Promise.resolve(), undefined, reservations);
  try {
    await until(() => f.workers.some((worker) => worker.request !== undefined));
    expect(f.errors).toEqual([]);
    // The adopted root's admission has no connection; the child's does.
    expect(admitted.filter((plan) => plan.connection).map((plan) => plan.pid)).toEqual([f.pid]);
    expect(headroom.flat()).toEqual([]);
    expect(page.snapshot().reservedBytes + 64 * 1024 ** 2).toBeGreaterThan(budgetBytes);
  } finally {
    await f.broker.kill(f.pid, 9);
    await f.dispose();
  }
});

async function groupAdapterFixture(maximumPages: number, variant = "issued") {
  const linked = await prepareLinkPlan({
    core: {
      id: "core",
      source: pieCore([0x10, 0]),
      cooperative: true,
      checkpoint: { module: "env", name: "check" },
      initializeMemory: [],
      initialize: [],
    },
    libraries: [],
    reserve: "reserve",
  });
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(256 * 1024 ** 2),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  });
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform);
  const program: { module: WebAssembly.Module; linkPlan?: SharedLinkPlan } = {
    module: linked.entryModule,
    linkPlan: linked.shared,
  };
  if (variant === "missing") delete program.linkPlan;
  if (variant === "forged") program.linkPlan = {} as SharedLinkPlan;
  if (variant === "cloned") program.linkPlan = structuredClone(linked.shared);
  if (variant === "adopted") program.linkPlan = adoptLinkPlan(linked.shared).shared;
  if (variant === "mismatched") program.module = (await groupLinkProgram()).module;
  const f = await fixture(false, Promise.resolve(), undefined, reservations, {
    ...program,
    memoryGroup: "new",
    memories: [{ kind: "private", maximumPages: pages(maximumPages), origin: "defined" }],
  });
  return { f, reservations };
}

test("group adapter memory is refused before group or Worker allocation", async () => {
  const { f, reservations } = await groupAdapterFixture(65_536);
  try {
    expect(f.workers).toHaveLength(0);
    expect(await f.supervisor.waitForExit(f.root.pid, f.pid)).toMatchObject({
      kind: "start-failed",
      error: "ENOMEM",
    });
    expect(f.broker.memoryGroups()).toHaveLength(0);
    expect(
      reservations.snapshot().holders.filter((holder) => holder.label === "memory-group"),
    ).toHaveLength(0);
  } finally {
    await f.dispose();
  }
});

test("a small group adapter memory is charged without charging the shared import twice", async () => {
  const { f, reservations } = await groupAdapterFixture(8);
  try {
    expect(f.workers.filter((worker) => worker.request)).toHaveLength(1);
    expect(
      reservations.snapshot().holders.filter((holder) => holder.label === "guest-memory"),
    ).toMatchObject([{ declaredBytes: 0 }, { declaredBytes: 8 * 65_536 }]);
    expect(
      reservations.snapshot().holders.filter((holder) => holder.label === "memory-group"),
    ).toMatchObject([{ declaredBytes: 64 * 65_536 }]);
    await f.broker.kill(f.pid, 9);
    await until(() => f.broker.workerMemory().length === 0);
    expect(
      reservations.snapshot().holders.filter((holder) => holder.label === "guest-memory"),
    ).toMatchObject([{ declaredBytes: 0 }]);
  } finally {
    await f.dispose();
  }
});

for (const variant of ["missing", "forged", "cloned", "adopted", "mismatched"]) {
  test(`child ${variant} group plan is rejected before group or Worker acquisition`, async () => {
    const { f, reservations } = await groupAdapterFixture(8, variant);
    try {
      expect(await f.supervisor.waitForExit(f.root.pid, f.pid)).toMatchObject({
        kind: "start-failed",
        error: "ENOEXEC",
      });
      expect(f.workers).toHaveLength(0);
      expect(f.broker.memoryGroups()).toEqual([]);
      expect(
        reservations.snapshot().holders.filter((entry) => entry.label === "memory-group"),
      ).toEqual([]);
    } finally {
      await f.dispose();
    }
  });
}

test("real nested and inherited-thread launches reuse the admitted compiled group image", async () => {
  const previous = process.env.WAFFLE_MEMORY_WORKER_ENTRY;
  process.env.WAFFLE_MEMORY_WORKER_ENTRY = new URL(
    "./fixtures/linked-nested-node-worker.ts",
    import.meta.url,
  ).href;
  const program = await groupLinkProgram();
  let f: Awaited<ReturnType<typeof fixture>> | undefined;
  try {
    f = await fixture(true, Promise.resolve(), undefined, testReservations(), {
      ...program,
      memoryGroup: "new",
      inheritGroup: true,
    });
    const exit = await f.supervisor.waitForExit(f.root.pid, f.pid);
    expect(exit).toMatchObject({ kind: "exited", code: 0 });
    expect(f.workers).toHaveLength(2);
    const parent = f.workers[0]!.request!;
    const child = f.workers[1]!.request!;
    expect(child.memoryGroup?.memory).toBe(parent.memoryGroup?.memory);
    expect(child.module).toBe(parent.module);
    expect(Reflect.get(child, "linkPlan")).toBe(program.linkPlan);
    expect(Reflect.get(child, "worker")).toEqual({ resourceLimits: { stackSizeMb: 4 } });
    expect(f.errors).toEqual([]);
  } finally {
    await f?.dispose();
    if (previous === undefined) delete process.env.WAFFLE_MEMORY_WORKER_ENTRY;
    else process.env.WAFFLE_MEMORY_WORKER_ENTRY = previous;
  }
});

// Port messages and shared observations can arrive in either order after start-posted.
const requiredPageStartOrder: readonly ProcessStartStep[] = [
  "launching",
  "worker-constructed",
  "start-posted",
  "running",
];

test("start states report a real worker running even when intermediate observations coalesce", async () => {
  const stop = Promise.withResolvers<void>();
  const f = await fixture(true, stop.promise);
  try {
    const state = () => f.broker.startStates().find((entry) => entry.pid === f.pid);
    await until(() => state()?.step === "running");
    const started = state()!;
    expect(started).toMatchObject({
      pid: f.pid,
      parentPid: f.root.pid,
      generation: 1,
      executable: "fixture",
    });
    const times = requiredPageStartOrder.map((step) => started.at[step]);
    expect(times.every((time) => typeof time === "number")).toBe(true);
    expect(times).toEqual(times.toSorted((a, b) => a! - b!));
    for (const step of ["worker-started", "memory-bound", "instantiated"] as const) {
      const observed = started.at[step];
      if (observed === undefined) continue;
      expect(observed).toBeGreaterThanOrEqual(started.at["start-posted"]!);
      expect(observed).toBeLessThanOrEqual(started.at.running!);
    }
    for (const step of ["runtime-loaded", "group-joined", "modules-loaded"] as const)
      if (started.at[step] !== undefined)
        expect(started.at[step]).toBeGreaterThanOrEqual(started.at["start-posted"]!);
    await f.broker.kill(f.pid, 9);
    await f.supervisor.waitForExit(f.root.pid, f.pid);
    await until(() => !f.broker.startStates().some((entry) => entry.pid === f.pid));
    expect(f.errors).toEqual([]);
  } finally {
    stop.resolve();
    await f.dispose();
  }
});

test("a start whose worker never answers stays at start-posted until its first message", async () => {
  const f = await fixture(false);
  try {
    const state = () => f.broker.startStates().find((entry) => entry.pid === f.pid);
    expect(state()?.step).toBe("start-posted");
    expect(Object.keys(state()!.at).toSorted()).toEqual(
      ["launching", "start-posted", "worker-constructed"].toSorted(),
    );
    const worker = f.workers.find((entry) => entry.request)!;
    worker.onmessage?.({ data: { type: "phase", name: "worker-start", duration: 0 } });
    expect(state()?.step).toBe("worker-started");
    // Bootstrap progress and binding share the memory sample cell: visible without a message.
    const sampler = createWorkerMemorySampler(worker.request!.memoryObservation!);
    const before = performance.now();
    sampler.progress("group-joined");
    const joined = state()!;
    expect(joined.step).toBe("group-joined");
    expect(joined.at["group-joined"]).toBeGreaterThanOrEqual(before - 1);
    expect(joined.at["group-joined"]).toBeLessThanOrEqual(performance.now() + 1);
    expect(f.broker.workerMemory().find((sample) => sample.pid === f.pid)?.bytes).toBeNull();
    Atomics.store(new BigInt64Array(worker.request!.memoryObservation!), 0, 65536n);
    expect(state()?.step).toBe("memory-bound");
    expect(state()?.at["group-joined"]).toBe(joined.at["group-joined"]);
    expect(markStarted(f.supervisor.get(f.pid)!.outcome)).toBe(true);
    expect(state()).toMatchObject({ step: "running", pid: f.pid });
    expect(state()?.at.instantiated).toBeUndefined();
    worker.onmessage?.({ data: { type: "phase", name: "instantiate", duration: 0 } });
    expect(state()?.step).toBe("running");
    worker.onmessage?.({ data: { type: "exit", code: 0 } });
    await f.supervisor.waitForExit(f.root.pid, f.pid);
    expect(state()).toBeUndefined();
  } finally {
    await f.dispose();
  }
});

test("an embedder launch still preparing its worker is listed at launching", async () => {
  let gate: Promise<void> | undefined;
  const held = Promise.withResolvers<void>();
  const f = await fixture(false, Promise.resolve(), undefined, testReservations(), {
    launchGate: () => gate,
  });
  try {
    gate = held.promise;
    const starting = f.spawn();
    await until(() => f.broker.startStates().some((entry) => entry.pid !== f.pid));
    const pending = f.broker.startStates().find((entry) => entry.pid !== f.pid)!;
    expect(pending.step).toBe("launching");
    expect(Object.keys(pending.at)).toEqual(["launching"]);
    held.resolve();
    const pid = await starting;
    expect(pid).toBe(pending.pid);
    const launched = f.broker.startStates().find((entry) => entry.pid === pid);
    expect(launched?.step).toBe("start-posted");
    expect(launched?.at.launching).toBe(pending.at.launching);
  } finally {
    held.resolve();
    await f.dispose();
  }
});

test("a pending guest exit proof does not retain WorkerImage or its launch buffers", async () => {
  let closeListener: ((event: Event) => void) | undefined;
  let ticketOutcome: boolean | undefined;
  const ticket = {
    controlAllocated() {},
    stopped(unmapped = true) {
      ticketOutcome = unmapped;
    },
    failed() {},
  };
  let workerRef!: WeakRef<object>;
  let imageRef!: WeakRef<WorkerImage>;
  let memoryRef!: WeakRef<BigInt64Array>;
  let claimRef!: WeakRef<Int32Array<SharedArrayBuffer>>;
  let startRef!: WeakRef<object>;
  let outcomeRef!: WeakRef<object>;
  const pool = new ReadyWorkerPool();
  const buildDetached = async () => {
    const start = { pid: 9, parentPid: 1, job: 1, generation: 1, executable: "/gc", at: {} };
    const memory = new BigInt64Array(new SharedArrayBuffer(8));
    const claim = new Int32Array(new SharedArrayBuffer(4));
    initializeBootstrapClaim(claim);
    const outcome = outcomeWord();
    const fakeWorker = {
      onmessage: null as ((event: MessageEvent) => void) | null,
      onerror: null as ((event: ErrorEvent) => void) | null,
      addEventListener(type: string, listener: (event: Event) => void) {
        if (type === "close") closeListener = listener;
      },
      removeEventListener(type: string, listener: (event: Event) => void) {
        if (type === "close" && closeListener === listener) closeListener = undefined;
      },
      postMessage() {},
      terminate() {},
    };
    workerRef = new WeakRef(fakeWorker);
    startRef = new WeakRef(start);
    memoryRef = new WeakRef(memory);
    claimRef = new WeakRef(claim);
    outcomeRef = new WeakRef(outcome);
    const image = new WorkerImage(start, memory, claim, outcome, {
      recoverReservations() {},
    });
    imageRef = new WeakRef(image);
    image.construct(
      pool,
      () => fakeWorker as unknown as Worker,
      () => ticket,
      undefined,
      () => {},
    );
    const channel = new MessageChannel();
    channel.port1.close();
    image.publish(
      {
        filesystem: { port: channel.port2 },
      } as unknown as RuntimeWorkerRequest,
      undefined,
      undefined,
      { message() {}, error() {}, publicationFailed() {} },
    );
    channel.port2.close();
    await image.terminate(false, undefined, () => {});
    return image.detachExitObserver();
  };
  try {
    const detached = await buildDetached();
    detached.observer.whenExited(detached.settleTicket);
    expect(ticketOutcome).toBeUndefined();
    expect(
      await collectGarbage(
        () =>
          imageRef.deref() === undefined &&
          memoryRef.deref() === undefined &&
          claimRef.deref() === undefined &&
          startRef.deref() === undefined &&
          outcomeRef.deref() === undefined &&
          workerRef.deref() === undefined,
      ),
    ).toBe(true);
    // Delivering late exit proof still settles the ticket even after all live image state was collected.
    closeListener?.({ isTrusted: true } as Event);
    expect(ticketOutcome).toBe(true);
  } finally {
    pool.dispose();
  }
}, 20_000);

/** Live park-lane charges: one per image whose park the page, owner or kernel still maps. */
function parkLanes(reservations: ReturnType<typeof testReservations>): number {
  return reservations
    .snapshot()
    .holders.filter((holder) => holder.declaredBytes === PARK_LANE_BYTES).length;
}

for (const failure of ["exit before construction", "construct", "publish"] as const)
  test(`a launch failing at ${failure} returns its park lane and filesystem lane`, async () => {
    const reservations = testReservations();
    let fail: "construct" | "publish" | undefined;
    let exitBeforeLaunch = false;
    const released: { readonly pid: number; readonly unmapped: boolean }[] = [];
    const f = await fixture(false, Promise.resolve(), undefined, reservations, {
      failWorker: () => fail,
      releaseLanes: (identity, unmapped) => released.push({ pid: identity.contextKey, unmapped }),
      // A kill selected while the launch runs: the broker allocates the park lane, then its
      // pre-construction outcome check refuses before any attachment exists.
      beforeLaunch: (context) => {
        if (exitBeforeLaunch) claimOutcome(context.outcome, { kind: "signaled", code: 9 });
      },
    });
    try {
      // End the fixture's first child so the baseline is the adopted root alone.
      await f.broker.kill(f.pid, 9);
      await f.supervisor.waitForExit(f.root.pid, f.pid);
      await until(
        () => f.broker.workerMemory().length === 0 && onlyAdoptedRootLane(f.broker, f.root.pid),
      );
      const baseline = parkLanes(reservations);
      if (failure === "exit before construction") exitBeforeLaunch = true;
      else fail = failure;
      const pid = await f.spawn();
      fail = undefined;
      exitBeforeLaunch = false;
      await f.supervisor.waitForExit(f.root.pid, pid);
      await until(() => parkLanes(reservations) === baseline);
      expect(f.workers.filter((worker) => worker.request)).toHaveLength(1);
    } finally {
      await f.dispose();
    }
    // Lanes return once no transport names them (here, at disposal). The failed launch's lane
    // was recorded as stopped and unmapped: no Worker ever received it. The root, the first
    // child and the failed launch each return one.
    expect(released.every((lane) => lane.unmapped)).toBe(true);
    expect(new Set(released.map((lane) => lane.pid)).size).toBe(3);
  });

test("a stopping image is terminated only after the owner acknowledged its retirement", async () => {
  const held: (() => void)[] = [];
  let holding = false;
  // A started guest: an unstarted bootstrap is terminated at revocation, before any settlement.
  const f = await fixture(true, Promise.resolve(), undefined, testReservations(), {
    ownerMessages: (data, deliver) => {
      if (holding && data.type === OwnerPageType.IMAGE_SETTLED) held.push(deliver);
      else deliver();
    },
  });
  try {
    await until(() => f.broker.workerMemory()[0]?.bytes === 196608);
    const worker = f.workers.find((each) => each.request)!;
    holding = true;
    await f.broker.kill(f.pid, 9);
    await until(() => held.length > 0);
    // The owner settled its side but the page has not seen it: the Worker keeps running.
    await Bun.sleep(20);
    expect(worker.stopped).toBeUndefined();
    holding = false;
    for (const deliver of held.splice(0)) deliver();
    await f.supervisor.waitForExit(f.root.pid, f.pid);
    await until(() => worker.stopped !== undefined);
    expect(f.errors).toEqual([]);
  } finally {
    holding = false;
    for (const deliver of held.splice(0)) deliver();
    await f.dispose();
  }
});
