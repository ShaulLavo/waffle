import { expect, test } from "bun:test";
import { BrowserProcessBroker, createBrokerWith } from "../browser/process-broker.js";
import type { ProcessFilesystem } from "../browser/process-broker/contracts.js";
import type { NativeObservationOwner } from "../browser/process-broker/native-consumers.js";
import type { OwnerRoots } from "../browser/process-broker/owner-roots.js";
import type { ProcessOwnerHost } from "../browser/process-broker/process-owner.js";
import type { LifetimeArm } from "../core/lifetime.js";
import {
  reportWorkerLifetime,
  WorkerLifetimeType,
  type HoldWorkerLifetime,
  type WorkerLifetimeReply,
} from "../core/worker-exit-lock.js";
import { issuePlatform } from "../memory/platform.js";
import { SharedMemoryLedger } from "../memory/reservations.js";
import { controlLoad, packedControl } from "../proc/control.js";
import {
  armDirectoryStampUnit,
  directoryState,
  reserveDirectoryProcess,
  stampDirectoryAdmission,
} from "../proc/directory.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import { claimOutcome } from "../proc/outcome.js";
import type { OwnerLaunchPayload } from "../proc/owner/spawn.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { START_DIAGNOSTIC_WORDS } from "../proc/start-diagnostic.js";
import type { SpawnFinalizer } from "../proc/supervisor/spawn-finalizer.js";
import { ProcessTable } from "../proc/table.js";
import {
  createWorkerProcessTransport,
  type WorkerProcessTransport,
} from "../proc/worker-client.js";
import { revokeVfsIdentity } from "../vfs/runtime-bridge.js";
import { FakeLocks } from "./fixtures/fake-locks.js";
import { groupLinkProgram } from "./fixtures/group-link-program.js";
import {
  InProcessOwnerWorker,
  guestRequest,
  inProcessOwner,
  spawnableFilesystem,
} from "./owner-page-helpers.js";
import { createTestVfsIdentity } from "./vfs-test-fs.js";
import { PROCESS_WORDS } from "../proc/directory/admission.js";

/** The owner Worker's lock client id, distinct from the page's. */
const OWNER_LOCK_CLIENT = "owner-worker";

const STAMP_WITNESS = 86 + START_DIAGNOSTIC_WORDS;

const minimalWasm = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

function rowWords(directory: SharedArrayBuffer, slot: number): BigInt64Array {
  return new BigInt64Array(directory, 32 + slot * PROCESS_WORDS * 8, PROCESS_WORDS);
}

function admissionActive(directory: SharedArrayBuffer): bigint {
  return Atomics.load(new BigInt64Array(directory, 16, 1), 0) & 0xffffn;
}

function testReservations() {
  const platform = issuePlatform({ kind: "unbounded", source: "default" });
  return new SharedMemoryLedger(platform).openRuntime(platform);
}

function defaultTestFilesystem(): ProcessFilesystem {
  return spawnableFilesystem({
    connect() {
      throw new Error("unused");
    },
    revoke: revokeVfsIdentity,
    reap: revokeVfsIdentity,
    async quiesce() {},
  }) as ProcessFilesystem;
}

function createBrokerFixture(options: {
  ownerSource?: () => Worker;
  filesystem?: ProcessFilesystem;
  registry?: ExecutableRegistry;
  onError?: (error: unknown) => void;
  /** Proves the owner Worker's exit through these locks, as a browser page does. */
  ownerLocks?: FakeLocks;
}) {
  const identities = new ProcessIdentityAllocator();
  const table = new ProcessTable(identities);
  const registry = options.registry ?? new ExecutableRegistry();
  const reservations = testReservations();
  const owner = inProcessOwner();
  const filesystem = options.filesystem ?? defaultTestFilesystem();
  const errors: unknown[] = [];
  const broker = createBrokerWith(
    {
      processOwnerWorker: options.ownerSource ?? owner.source,
      reservations,
      identities,
      table,
      registry,
      filesystem,
      launch() {
        return { terminate() {} };
      },
      onError: options.onError ?? ((error) => void errors.push(error)),
    },
    options.ownerLocks ? { ownerLocks: options.ownerLocks } : {},
  );
  return { identities, table, registry, reservations, owner, filesystem, broker, errors };
}

async function adoptGroupRoot(f: ReturnType<typeof createBrokerFixture>) {
  const root = createWorkerProcessTransport({
    pid: f.identities.pid(),
    job: f.identities.job(),
    identity: f.identities.buffer,
    capacity: 8,
  });
  const vfs = createTestVfsIdentity();
  root.data = { filesystem: vfs };
  await f.broker.ready();
  await f.broker.adoptRuntimeRoot(root, { memory: [] });
  const member = f.broker.admitRootMemoryGroup(root.pid, await groupLinkProgram());
  member.request.port.close();
  return { root, vfs, member };
}

function createHeldRegistry(executable: string) {
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const registry = new ExecutableRegistry();
  registry.register(executable, {
    adapter: "fixture",
    async module() {
      entered.resolve();
      await gate.promise;
      return minimalWasm;
    },
  });
  return { registry, entered, gate };
}

function createHeldRollbackFilesystem(options: { readonly failRollback?: Error } = {}) {
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const fs = defaultTestFilesystem();
  const baseAttach = fs.attachSpawned!.bind(fs);
  const filesystem: ProcessFilesystem = {
    ...fs,
    async attachSpawned(template, attachOptions) {
      const staged = await baseAttach(template, attachOptions);
      return {
        ...staged,
        async rollback(refund) {
          entered.resolve();
          await gate.promise;
          if (options.failRollback) throw options.failRollback;
          await staged.rollback(refund);
        },
      };
    },
  };
  return { filesystem, entered, gate };
}

function lifetimeHold(message: unknown): HoldWorkerLifetime | undefined {
  if (typeof message !== "object" || message === null) return undefined;
  const hold = message as HoldWorkerLifetime;
  return hold.type === WorkerLifetimeType.HOLD ? hold : undefined;
}

function createControlledOwnerWorker(options: {
  readonly armed: boolean;
  readonly shouldFailTerminate?: () => Error | undefined;
  /** The owner answers the page's lifetime hold on these locks, under its own lock client. */
  readonly lifetimeLocks?: FakeLocks;
}) {
  let closeCb: ((event: Pick<Event, "isTrusted">) => void) | undefined;
  let innerWorker: InProcessOwnerWorker | undefined;
  let workerRef: Worker | undefined;
  let terminated = Promise.withResolvers<void>();
  const reported = Promise.withResolvers<LifetimeArm>();

  const source = () => {
    const inner = new InProcessOwnerWorker();
    innerWorker = inner;
    const base: Record<string, unknown> = {
      get onmessage() {
        return inner.onmessage;
      },
      set onmessage(fn: ((event: MessageEvent) => void) | null) {
        inner.onmessage = fn;
      },
      get onerror() {
        return inner.onerror;
      },
      set onerror(fn: ((event: ErrorEvent) => void) | null) {
        inner.onerror = fn;
      },
      postMessage(message: unknown) {
        const hold = lifetimeHold(message);
        const locks = options.lifetimeLocks;
        if (!hold || !locks) return inner.postMessage(message as never);
        const report = (reply: WorkerLifetimeReply) => {
          inner.onmessage?.({ data: reply } as MessageEvent);
          reported.resolve(hold.arm);
        };
        void locks.as(OWNER_LOCK_CLIENT, () => reportWorkerLifetime(hold, report));
      },
      terminate() {
        const failure = options.shouldFailTerminate?.();
        if (failure) throw failure;
        inner.terminated = true;
        inner.service.stop();
        terminated.resolve();
      },
    };
    if (options.armed) {
      base.addEventListener = (type: string, cb: (event: Pick<Event, "isTrusted">) => void) => {
        if (type === "close") closeCb = cb;
      };
      base.removeEventListener = () => {};
    }
    workerRef = base as unknown as Worker;
    return workerRef;
  };

  return {
    source,
    triggerClose: () => closeCb?.({ isTrusted: true }),
    resetTerminated: () => {
      terminated = Promise.withResolvers<void>();
    },
    terminated: () => terminated.promise,
    /** The arm the owner held and reported, once the page received its report. */
    lifetimeReported: () => reported.promise,
    inner: () => innerWorker,
    worker: () => workerRef,
  };
}

function stageDroppedRow(f: ReturnType<typeof createBrokerFixture>, root: WorkerProcessTransport) {
  const dropped = reserveDirectoryProcess(
    root,
    f.identities.pid(),
    root.pid,
    f.identities.job(),
    root.pid,
  );
  stampDirectoryAdmission(root.directory);
  armDirectoryStampUnit(root.directory, dropped.slot, dropped.pid);
  return { dropped, raw: rowWords(root.directory, dropped.slot) };
}

function receiveSyntheticSpawn(
  f: ReturnType<typeof createBrokerFixture>,
  root: WorkerProcessTransport,
  options: {
    readonly executable?: string;
    readonly contextKey: number;
    readonly sourceImage?: number;
    readonly attachment?: boolean;
    readonly id?: number;
    readonly commandTransfer?: boolean;
    readonly preselectExitCode?: number;
    readonly beforeReceive?: (pid: number) => void;
    readonly bindings?: readonly {
      fd: number;
      reference: number;
      rightsBase: bigint;
      rightsInheriting: bigint;
    }[];
    readonly resources?: readonly unknown[];
  },
) {
  const childPid = f.identities.pid();
  const childJob = f.identities.job();
  const child = reserveDirectoryProcess(root, childPid, root.pid, childJob, root.pid);
  if (options.preselectExitCode !== undefined) {
    claimOutcome(directoryState(child).signals.outcome, {
      kind: "exited",
      code: options.preselectExitCode,
    });
  }
  stampDirectoryAdmission(root.directory);
  const stamp = armDirectoryStampUnit(root.directory, child.slot, childPid);
  const raw = rowWords(root.directory, child.slot);
  const owners: OwnerRoots = Reflect.get(f.broker, "owners");
  const rootKey = owners.rootKey(root.pid)!;
  options.beforeReceive?.(childPid);
  owners.receipts.receive({
    kind: "spawn",
    root: rootKey,
    sourceImage: options.sourceImage ?? 1,
    id: options.id ?? 1,
    attachment: options.attachment ?? false,
    transport: {
      kind: "directory",
      directory: root.directory,
      slot: child.slot,
      pid: childPid,
      generation: 1,
      identity: root.identity,
      ...(options.commandTransfer ? { commandTransfer: { pid: root.pid, id: 1 } } : {}),
      bindings: options.bindings ? Array.from(options.bindings) : [],
      resources: options.resources ? Array.from(options.resources) : [],
      cwd: "/",
    },
    request: {
      ...guestRequest,
      executable: options.executable ?? guestRequest.executable,
      job: childJob,
    },
    contextKey: options.contextKey,
    cloned: false,
    parentContextKey: 1,
    parentCaller: { contextKey: 1, uid: 0, gid: 0, umask: 0o022 },
    stamp,
  } as OwnerLaunchPayload);
  return { childPid, childJob, child, raw, owners };
}

test("Gate 4: real BrowserProcessBroker disposal holds word 78 & STAMP_WITNESS through stopDisposalController/stopAll, then completes 3-step turn and seals stopping memory group before dispose resolves", async () => {
  const { registry, entered, gate } = createHeldRegistry("held-child");
  const f = createBrokerFixture({ registry });
  const { root, member } = await adoptGroupRoot(f);

  const { childPid, raw } = receiveSyntheticSpawn(f, root, {
    executable: "held-child",
    contextKey: 200,
  });

  await entered.promise;
  expect(Atomics.load(raw, 78)).toBe(packedControl(childPid, 0));
  expect(Atomics.load(raw, STAMP_WITNESS)).toBe(packedControl(childPid, 1));
  expect(admissionActive(root.directory)).toBe(1n);
  expect(f.broker.unendedMemoryGroups()).toBe(1);

  member.stopped();
  expect(f.broker.unendedMemoryGroups()).toBe(1);

  gate.resolve();
  await f.broker.dispose();

  expect(Atomics.load(raw, 78)).toBe(packedControl(childPid, 1));
  expect(Atomics.load(raw, STAMP_WITNESS)).toBe(packedControl(childPid, 0));
  expect(Atomics.load(raw, 71)).toBe(packedControl(childPid, 1));
  expect(Atomics.load(raw, 72)).toBe(packedControl(childPid, 1));
  expect(admissionActive(root.directory)).toBe(0n);
  expect(f.broker.unendedMemoryGroups()).toBe(0);
  expect(f.errors).toEqual([]);
  f.reservations.dispose();
});

test("Gate 4: proven-closed directory seals stopping group on dropped launch notice (active > 0) and delayed ownerExited without confirming abandoned row", async () => {
  const controlled = createControlledOwnerWorker({ armed: true });
  const f = createBrokerFixture({ ownerSource: controlled.source });
  const { root, member } = await adoptGroupRoot(f);
  f.broker.processOwner(root.pid);
  expect(controlled.inner()).toBeDefined();

  const { dropped, raw } = stageDroppedRow(f, root);
  member.stopped();
  expect(f.broker.unendedMemoryGroups()).toBe(1);

  let settled = false;
  const disposing = f.broker.dispose().then(() => {
    settled = true;
  });
  await controlled.terminated();
  await flushMicrotasks();
  expect(settled).toBe(false);
  expect(f.broker.unendedMemoryGroups()).toBe(1);

  controlled.triggerClose();
  await disposing;

  expect(settled).toBe(true);
  expect(f.broker.unendedMemoryGroups()).toBe(0);
  expect(Atomics.load(raw, 71)).toBe(packedControl(dropped.pid, 0));
  expect(Atomics.load(raw, 72)).toBe(packedControl(dropped.pid, 0));
  expect(Atomics.load(raw, 78)).toBe(packedControl(dropped.pid, 0));
  f.reservations.dispose();
});

test("Gate 4 + Sol R12 check #1: unarmed watch and onLost while disposed === true reject outer disposal promise cleanly with actual proof error, retaining group and leaving abandoned row unconfirmed", async () => {
  const unarmed = createControlledOwnerWorker({ armed: false });
  const fUnarmed = createBrokerFixture({ ownerSource: unarmed.source });
  const { root: rootA, member: memberA } = await adoptGroupRoot(fUnarmed);
  fUnarmed.broker.processOwner(rootA.pid);
  const { dropped: droppedA } = stageDroppedRow(fUnarmed, rootA);
  memberA.stopped();

  await expect(fUnarmed.broker.dispose()).rejects.toThrow("process owner exit is unproven");
  expect(fUnarmed.broker.unendedMemoryGroups()).toBe(1);
  expect(controlLoad(directoryState(droppedA).confirmed)).toBe(0);
  fUnarmed.reservations.dispose();

  const lost = createControlledOwnerWorker({ armed: true });
  const fLost = createBrokerFixture({ ownerSource: lost.source });
  const { root: rootB, member: memberB } = await adoptGroupRoot(fLost);
  fLost.broker.processOwner(rootB.pid);
  const { dropped: droppedB } = stageDroppedRow(fLost, rootB);
  memberB.stopped();

  const disposal = fLost.broker.dispose();
  await lost.terminated();
  await flushMicrotasks();
  const ownersB: OwnerRoots = Reflect.get(fLost.broker, "owners");
  const hostB: ProcessOwnerHost = ownersB.host;
  expect(Reflect.get(hostB, "disposed")).toBe(true);
  (Reflect.get(hostB, "ownerExitProofLost") as (w: Worker) => void).call(hostB, lost.worker()!);

  await expect(disposal).rejects.toThrow("process owner exit is unproven");
  expect(fLost.broker.unendedMemoryGroups()).toBe(1);
  expect(controlLoad(directoryState(droppedB).confirmed)).toBe(0);
  fLost.reservations.dispose();
});

test("Gate 4: thrown Worker.terminate() rejects first dispose() and retains group, then retry succeeds on same watch and seals group without replaying finalizers", async () => {
  let failTerminate = true;
  const terminateError = new Error("transient terminate failure");
  const controlled = createControlledOwnerWorker({
    armed: true,
    shouldFailTerminate: () => (failTerminate ? terminateError : undefined),
  });
  const f = createBrokerFixture({ ownerSource: controlled.source });
  const { root, member } = await adoptGroupRoot(f);
  f.broker.processOwner(root.pid);
  const { dropped } = stageDroppedRow(f, root);
  member.stopped();

  await expect(f.broker.dispose()).rejects.toThrow("Process broker cleanup failed");
  expect(f.broker.unendedMemoryGroups()).toBe(1);
  expect(f.broker.ownerStopFailure?.error).toBe(terminateError);

  failTerminate = false;
  controlled.resetTerminated();
  const retry = f.broker.dispose();
  await controlled.terminated();
  await flushMicrotasks();
  expect(f.broker.unendedMemoryGroups()).toBe(1);
  controlled.triggerClose();
  await retry;

  expect(f.broker.unendedMemoryGroups()).toBe(0);
  expect(controlLoad(directoryState(dropped).confirmed)).toBe(0);
  f.reservations.dispose();
});

function createUnfencedLaneFs() {
  let triggerKernelStopped: (() => void) | undefined;
  const fs = defaultTestFilesystem();
  const filesystem: ProcessFilesystem = {
    ...fs,
    openSpawnLane(stopped) {
      triggerKernelStopped = stopped;
      return {
        laneId: 1,
        sab: new SharedArrayBuffer(64),
        ownerEpoch: 1,
        port: new MessageChannel().port2,
      };
    },
    async fenceSpawnLane() {
      return false;
    },
    releaseSpawnLane() {},
  };
  return { filesystem, triggerKernelStopped: () => triggerKernelStopped!() };
}

function mockImportFailure(
  broker: BrowserProcessBroker,
  message: string,
  onDiscard?: (token: unknown) => void,
): void {
  const descriptors = Reflect.get(broker, "descriptors") as {
    discard: () => { discard(token: unknown): void };
    forProcess: (t: unknown) => { import(t: unknown): never; discard(t: unknown): void };
  };
  const origForProcess = descriptors.forProcess.bind(descriptors);
  descriptors.forProcess = (transport: unknown) => {
    const base = origForProcess(transport);
    return {
      ...base,
      import() {
        throw new Error(message);
      },
      ...(onDiscard ? { discard: onDiscard } : {}),
    };
  };
  if (onDiscard) {
    const origDiscard = descriptors.discard.bind(descriptors);
    descriptors.discard = () => ({
      discard(token: unknown) {
        onDiscard(token);
        if (typeof token === "object" && token && ("kind" in token || "id" in token)) return;
        origDiscard().discard(token);
      },
    });
  }
}

test("Gate 4: with BOTH ownerExited held AND kernelFenced === false, OwnerRoots joins ownerExitProof first and then kernelStopped synchronously seals group", async () => {
  const controlled = createControlledOwnerWorker({ armed: true });
  const { filesystem: fsWithLane, triggerKernelStopped } = createUnfencedLaneFs();

  const f = createBrokerFixture({ filesystem: fsWithLane, ownerSource: controlled.source });
  const { root, member } = await adoptGroupRoot(f);
  f.broker.processOwner(root.pid);
  const { dropped } = stageDroppedRow(f, root);
  member.stopped();

  let brokerDisposed = false;
  const disposing = f.broker.dispose().then(() => {
    brokerDisposed = true;
  });
  await controlled.terminated();
  await flushMicrotasks();
  const owners: OwnerRoots = Reflect.get(f.broker, "owners");
  expect(owners.host.kernelFenced).toBe(false);
  expect(owners.host.ownerStopped).toBe(false);
  expect(brokerDisposed).toBe(false);

  controlled.triggerClose();
  await disposing;
  expect(brokerDisposed).toBe(true);
  expect(f.broker.unendedMemoryGroups()).toBe(1);

  triggerKernelStopped();
  expect(f.broker.unendedMemoryGroups()).toBe(0);
  expect(controlLoad(directoryState(dropped).confirmed)).toBe(0);
  f.reservations.dispose();
});

test("Gate 4: failed broker disposal discard after takeover rejects disposeProcesses() without hanging and leaves words 78, 71, 72 untouched", async () => {
  const { registry, entered, gate } = createHeldRegistry("held-discard");
  const f = createBrokerFixture({ registry });
  const { root, member } = await adoptGroupRoot(f);
  member.stopped();

  const discardError = new Error("disposal token discard exploded");
  const descriptors = Reflect.get(f.broker, "descriptors") as {
    discard: () => { discard(token: unknown): void };
  };
  const origDiscard = descriptors.discard.bind(descriptors);
  descriptors.discard = () => ({
    discard(token: unknown) {
      if (token && (token as { fail?: boolean }).fail) throw discardError;
      origDiscard().discard(token);
    },
  });

  const { childPid, raw } = receiveSyntheticSpawn(f, root, {
    executable: "held-discard",
    contextKey: 210,
    resources: [{ kind: "plain", token: { fail: true } }],
  });

  await entered.promise;
  gate.resolve();
  await expect(f.broker.dispose()).rejects.toThrow("Process broker cleanup failed");

  expect(Atomics.load(raw, 78)).toBe(packedControl(childPid, 0));
  expect(Atomics.load(raw, 71)).toBe(packedControl(childPid, 0));
  expect(Atomics.load(raw, 72)).toBe(packedControl(childPid, 0));
  f.reservations.dispose();
});

async function verifyClosedRootAbandonment(options: {
  readonly f: ReturnType<typeof createBrokerFixture>;
  readonly root: WorkerProcessTransport;
  readonly entered: PromiseWithResolvers<void>;
  readonly gate: PromiseWithResolvers<void>;
  readonly childPid: number;
  readonly raw: BigInt64Array;
  readonly owners: OwnerRoots;
  readonly discarded: readonly unknown[];
  readonly retainedToken: unknown;
}) {
  await options.entered.promise;
  expect(admissionActive(options.root.directory)).toBe(1n);

  const fencing = options.owners.receipts.fence(true);
  expect(admissionActive(options.root.directory)).toBe(0n);
  expect(Atomics.load(options.raw, STAMP_WITNESS)).toBe(packedControl(options.childPid, 0));
  expect(Atomics.load(options.raw, 78)).toBe(packedControl(options.childPid, 0));

  options.gate.resolve();
  await fencing;
  await options.f.broker.dispose();

  expect(options.discarded).toContain(options.retainedToken);
  expect(Atomics.load(options.raw, 71)).toBe(packedControl(options.childPid, 0));
  expect(Atomics.load(options.raw, 72)).toBe(packedControl(options.childPid, 0));
  expect(Atomics.load(options.raw, 78)).toBe(packedControl(options.childPid, 0));
  expect(admissionActive(options.root.directory)).toBe(0n);
}

test("Gate 4: held-await closed-root abandonment (SpawnReceipts.fence(true)) claims abandoned synchronously before await, discards tokens, abandons NativeObservationOwner without writing word 78, and never confirms", async () => {
  const { filesystem, entered, gate } = createHeldRollbackFilesystem();
  const discarded: unknown[] = [];
  const f = createBrokerFixture({ filesystem });
  const { root, member } = await adoptGroupRoot(f);
  member.stopped();

  mockImportFailure(f.broker, "force failAdmitted rollback", (token) => discarded.push(token));

  const retainedToken = { kind: "retained-token" };
  const { childPid, raw, owners } = receiveSyntheticSpawn(f, root, {
    contextKey: 220,
    bindings: [{ fd: 3, reference: 0, rightsBase: 0n, rightsInheriting: 0n }],
    resources: [{ kind: "plain", token: retainedToken }],
  });

  await verifyClosedRootAbandonment({
    f,
    root,
    entered,
    gate,
    childPid,
    raw,
    owners,
    discarded,
    retainedToken,
  });
  const observationOwners = Reflect.get(f.broker, "observationOwners") as Map<
    number,
    NativeObservationOwner
  >;
  expect(observationOwners.has(childPid)).toBe(false);
  f.reservations.dispose();
});

test("Gate 4: failed non-command rollback after disposal takeover rejects broker.dispose() without hanging and leaves words 78, 71, 72 untouched", async () => {
  const { filesystem, entered, gate } = createHeldRollbackFilesystem({
    failRollback: new Error("rollback exploded during disposal"),
  });
  const f = createBrokerFixture({ filesystem });
  const { root, member } = await adoptGroupRoot(f);
  member.stopped();

  const descriptors = Reflect.get(f.broker, "descriptors") as {
    forProcess: (t: unknown) => { import(t: unknown): never; discard(t: unknown): void };
  };
  const origForProcess = descriptors.forProcess.bind(descriptors);
  descriptors.forProcess = (transport: unknown) => {
    const base = origForProcess(transport);
    return {
      ...base,
      import() {
        throw new Error("force failAdmitted before registered");
      },
    };
  };

  const { childPid, raw } = receiveSyntheticSpawn(f, root, {
    contextKey: 230,
    bindings: [{ fd: 3, reference: 0, rightsBase: 0n, rightsInheriting: 0n }],
    resources: [{ kind: "plain", token: { id: "fail-rollback-token" } }],
  });

  await entered.promise;
  const disposing = f.broker.dispose();
  await flushMicrotasks();
  gate.resolve();
  await expect(disposing).rejects.toThrow("Process broker cleanup failed");

  expect(Atomics.load(raw, 78)).toBe(packedControl(childPid, 0));
  expect(Atomics.load(raw, 71)).toBe(packedControl(childPid, 0));
  expect(Atomics.load(raw, 72)).toBe(packedControl(childPid, 0));
  f.reservations.dispose();
});

test("Gate 4: non-command attachment refusal drains registered child controller before words 78/71/72 and retains stop authority on failure", async () => {
  // Case 1: Attachment refusal with a registered child controller whose stop is held ->
  // words 78/71/72 and STAMP_WITNESS stay untouched until stop drains, then all 3 publish.
  const f = createBrokerFixture({});
  const { root, member } = await adoptGroupRoot(f);
  member.stopped();

  const childPid = f.identities.pid();
  const childJob = f.identities.job();
  const child = reserveDirectoryProcess(root, childPid, root.pid, childJob, root.pid);
  stampDirectoryAdmission(root.directory);
  const stamp = armDirectoryStampUnit(root.directory, child.slot, childPid);
  const raw = rowWords(root.directory, child.slot);

  const stopEntered = Promise.withResolvers<void>();
  const stopGate = Promise.withResolvers<void>();
  let stopCalls = 0;
  f.broker.registerController(childPid, {
    async stop() {
      stopCalls += 1;
      stopEntered.resolve();
      await stopGate.promise;
    },
  });

  const owners: OwnerRoots = Reflect.get(f.broker, "owners");
  owners.receipts.receive({
    kind: "spawn",
    root: owners.rootKey(root.pid)!,
    sourceImage: 999,
    id: 1,
    attachment: true,
    transport: {
      kind: "directory",
      directory: root.directory,
      slot: child.slot,
      pid: childPid,
      generation: 1,
      identity: root.identity,
      bindings: [],
      resources: [],
      cwd: "/",
    },
    request: { ...guestRequest, job: childJob },
    contextKey: 250,
    cloned: false,
    parentContextKey: 1,
    parentCaller: { contextKey: 1, uid: 0, gid: 0, umask: 0o022 },
    stamp,
  } as OwnerLaunchPayload);

  // Stop callback MUST run before the 3-step turn publishes words 78/71/72!
  await stopEntered.promise;
  expect(stopCalls).toBe(1);
  expect(Atomics.load(raw, 78)).toBe(packedControl(childPid, 0));
  expect(Atomics.load(raw, STAMP_WITNESS)).toBe(packedControl(childPid, 1));
  expect(Atomics.load(raw, 71)).toBe(packedControl(childPid, 0));
  expect(Atomics.load(raw, 72)).toBe(packedControl(childPid, 0));

  stopGate.resolve();
  await owners.receipts.admitted(childPid);
  expect(Atomics.load(raw, 78)).toBe(packedControl(childPid, 1));
  expect(Atomics.load(raw, STAMP_WITNESS)).toBe(packedControl(childPid, 0));
  expect(Atomics.load(raw, 71)).toBe(packedControl(childPid, 1));
  expect(Atomics.load(raw, 72)).toBe(packedControl(childPid, 1));
  expect(admissionActive(root.directory)).toBe(0n);
  await f.broker.dispose();
  f.reservations.dispose();

  // Case 2: Controller stop fails on attachment refusal -> words 78/71/72 stay 0,
  // stop authority is NOT cleared, and broker.dispose() rejects with the stop failure.
  const fFail = createBrokerFixture({});
  const { root: rootFail, member: memberFail } = await adoptGroupRoot(fFail);
  memberFail.stopped();

  const failPid = fFail.identities.pid();
  const failJob = fFail.identities.job();
  const failChild = reserveDirectoryProcess(rootFail, failPid, rootFail.pid, failJob, rootFail.pid);
  stampDirectoryAdmission(rootFail.directory);
  const failStamp = armDirectoryStampUnit(rootFail.directory, failChild.slot, failPid);
  const failRaw = rowWords(rootFail.directory, failChild.slot);
  const stopFailure = new Error("child controller stop failed");
  fFail.broker.registerController(failPid, {
    async stop() {
      throw stopFailure;
    },
  });

  const failOwners: OwnerRoots = Reflect.get(fFail.broker, "owners");
  failOwners.receipts.receive({
    kind: "spawn",
    root: failOwners.rootKey(rootFail.pid)!,
    sourceImage: 999,
    id: 2,
    attachment: true,
    transport: {
      kind: "directory",
      directory: rootFail.directory,
      slot: failChild.slot,
      pid: failPid,
      generation: 1,
      identity: rootFail.identity,
      bindings: [],
      resources: [],
      cwd: "/",
    },
    request: { ...guestRequest, job: failJob },
    contextKey: 251,
    cloned: false,
    parentContextKey: 1,
    parentCaller: { contextKey: 1, uid: 0, gid: 0, umask: 0o022 },
    stamp: failStamp,
  } as OwnerLaunchPayload);
  await failOwners.receipts.admitted(failPid);

  expect(Atomics.load(failRaw, 78)).toBe(packedControl(failPid, 0));
  expect(Atomics.load(failRaw, STAMP_WITNESS)).toBe(packedControl(failPid, 1));
  expect(Atomics.load(failRaw, 71)).toBe(packedControl(failPid, 0));
  expect(Atomics.load(failRaw, 72)).toBe(packedControl(failPid, 0));
  const obsOwners = Reflect.get(fFail.broker, "observationOwners") as Map<
    number,
    NativeObservationOwner
  >;
  expect(obsOwners.has(failPid)).toBe(true);
  await expect(fFail.broker.dispose()).rejects.toThrow("Process broker cleanup failed");
  expect(Atomics.load(failRaw, 78)).toBe(packedControl(failPid, 0));
  expect(Atomics.load(failRaw, 71)).toBe(packedControl(failPid, 0));
  expect(Atomics.load(failRaw, 72)).toBe(packedControl(failPid, 0));
  fFail.reservations.dispose();
});

test("Gate 4: admitted no-Worker retirement failure landing BEFORE dispose() stays retained and rejects broker.dispose()", async () => {
  const rollbackError = new Error("pre-disposal rollback exploded");
  const { filesystem, entered, gate } = createHeldRollbackFilesystem({
    failRollback: rollbackError,
  });
  const f = createBrokerFixture({ filesystem });
  const { root, member } = await adoptGroupRoot(f);
  member.stopped();

  mockImportFailure(f.broker, "force failAdmitted before dispose", () => {});

  const { childPid, raw, owners } = receiveSyntheticSpawn(f, root, {
    contextKey: 235,
    bindings: [{ fd: 3, reference: 0, rightsBase: 0n, rightsInheriting: 0n }],
    resources: [{ kind: "plain", token: { id: "pre-disposal-token" } }],
  });

  // Let rollback fail completely BEFORE calling broker.dispose()!
  await entered.promise;
  gate.resolve();
  await owners.receipts.admitted(childPid);
  await flushMicrotasks();

  expect(Atomics.load(raw, 78)).toBe(packedControl(childPid, 0));
  expect(Atomics.load(raw, STAMP_WITNESS)).toBe(packedControl(childPid, 1));
  expect(Atomics.load(raw, 71)).toBe(packedControl(childPid, 0));
  expect(Atomics.load(raw, 72)).toBe(packedControl(childPid, 0));

  // Later broker.dispose() MUST observe the failed finalizer and reject — never resolve silently!
  let disposalError: unknown;
  try {
    await f.broker.dispose();
  } catch (error) {
    disposalError = error;
  }
  expect(disposalError).toBeInstanceOf(AggregateError);
  expect((disposalError as AggregateError).errors).toContain(rollbackError);
  expect(Atomics.load(raw, 78)).toBe(packedControl(childPid, 0));
  expect(Atomics.load(raw, STAMP_WITNESS)).toBe(packedControl(childPid, 1));
  expect(Atomics.load(raw, 71)).toBe(packedControl(childPid, 0));
  expect(Atomics.load(raw, 72)).toBe(packedControl(childPid, 0));
  f.reservations.dispose();
});

test("Gate 4: actual Web Locks loss (LifetimeAnchors anchor theft) with BOTH proofs initially missing rejects disposal and leaves abandoned row unconfirmed", async () => {
  const locks = new FakeLocks();
  const prevLocks = Object.getOwnPropertyDescriptor(globalThis.navigator, "locks");
  Object.defineProperty(globalThis.navigator, "locks", {
    value: locks,
    configurable: true,
    writable: true,
  });
  try {
    const controlled = createControlledOwnerWorker({ armed: false, lifetimeLocks: locks });
    const { filesystem: fsWithLane, triggerKernelStopped } = createUnfencedLaneFs();
    const f = createBrokerFixture({
      filesystem: fsWithLane,
      ownerSource: controlled.source,
      ownerLocks: locks,
    });
    const { root, member } = await adoptGroupRoot(f);
    f.broker.processOwner(root.pid);

    // The owner held the host's real LifetimeAnchors arm and reported its lock client, so the
    // host armed its Web Locks exit watch.
    const owners: OwnerRoots = Reflect.get(f.broker, "owners");
    const host: ProcessOwnerHost = owners.host;
    const arm = await controlled.lifetimeReported();

    const { dropped, raw } = stageDroppedRow(f, root);
    member.stopped();

    const disposal = f.broker.dispose();
    await controlled.terminated();
    await flushMicrotasks();
    expect(owners.host.kernelFenced).toBe(false);
    expect(owners.host.ownerStopped).toBe(false);
    expect(Reflect.get(host, "disposed")).toBe(true);

    // Steal every anchor lock via FakeLocks so LifetimeAnchors.drop() -> lose() -> onLost() fires naturally!
    for (const anchor of arm.anchors) {
      await locks.as("attacker", () => locks.request(anchor, { steal: true }, () => {}));
    }

    await expect(disposal).rejects.toThrow("process owner exit is unproven");
    expect(f.broker.unendedMemoryGroups()).toBe(1);
    expect(Atomics.load(raw, 71)).toBe(packedControl(dropped.pid, 0));
    expect(Atomics.load(raw, 72)).toBe(packedControl(dropped.pid, 0));
    expect(Atomics.load(raw, 78)).toBe(packedControl(dropped.pid, 0));

    // Even after kernelStopped fires, unproven ownerStopped keeps the group unended and row unconfirmed.
    triggerKernelStopped();
    expect(f.broker.unendedMemoryGroups()).toBe(1);
    expect(Atomics.load(raw, 71)).toBe(packedControl(dropped.pid, 0));
    expect(Atomics.load(raw, 72)).toBe(packedControl(dropped.pid, 0));
    f.reservations.dispose();
  } finally {
    if (prevLocks) Object.defineProperty(globalThis.navigator, "locks", prevLocks);
    else Reflect.deleteProperty(globalThis.navigator, "locks");
  }
});

test("Gate 4: unadmitted rejectSpawn held-await closed-root abandonment claims abandoned synchronously before await and never confirms", async () => {
  const { filesystem, entered, gate } = createHeldRollbackFilesystem();
  const discarded: unknown[] = [];
  const f = createBrokerFixture({ filesystem });
  const { root, member } = await adoptGroupRoot(f);
  member.stopped();

  const descriptors = Reflect.get(f.broker, "descriptors") as {
    discard: () => { discard(token: unknown): void };
    forProcess: (t: unknown) => never;
  };
  descriptors.forProcess = () => {
    throw new Error("force unadmitted rejectSpawn");
  };
  const origDiscard = descriptors.discard.bind(descriptors);
  descriptors.discard = () => ({
    discard(token: unknown) {
      discarded.push(token);
      if (typeof token === "object" && token && "kind" in token) return;
      origDiscard().discard(token);
    },
  });

  const retainedToken = { kind: "unadmitted-token" };
  const { childPid, raw, owners } = receiveSyntheticSpawn(f, root, {
    contextKey: 240,
    resources: [{ kind: "plain", token: retainedToken }],
  });

  await verifyClosedRootAbandonment({
    f,
    root,
    entered,
    gate,
    childPid,
    raw,
    owners,
    discarded,
    retainedToken,
  });
  f.reservations.dispose();
});

test("Sol R12 check #2: runtime.dispose() distinguishes non-ended groups (keeps page guard held) from already-ended draining groups (disposes cleanly) and releases page guard on retry after thrown terminate()", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);

  const runRuntimeCase = (ownerSetup: string, verify: string) => {
    const script = `
      import assert from "node:assert/strict";
      import { createRuntime } from ${url("../runtime.ts")};
      import { BrowserProcessBroker } from ${url("../browser/process-broker.ts")};
      import { createWorkerProcessTransport } from ${url("../proc/worker-client.ts")};
      import { armDirectoryStampUnit, reserveDirectoryProcess, stampDirectoryAdmission } from ${url("../proc/directory.ts")};
      import { InProcessOwnerWorker } from ${url("./owner-page-helpers.ts")};
      import { createTestVfsIdentity } from ${url("./vfs-test-fs.ts")};
      import { groupLinkProgram } from ${url("./fixtures/group-link-program.ts")};
      let broker;
      let identities;
      ${ownerSetup}
      await runtime.filesystem.ready();
      await runtime.processes();
      const root = createWorkerProcessTransport({
        pid: identities.pid(),
        job: identities.job(),
        identity: identities.buffer,
        capacity: 8,
      });
      root.data = { filesystem: createTestVfsIdentity() };
      await broker.adoptRuntimeRoot(root, { memory: [] });
      const member = broker.admitRootMemoryGroup(root.pid, await groupLinkProgram());
      member.request.port.close();
      ${verify}
    `;
    const result = Bun.spawnSync({
      cmd: [process.execPath, "-e", script],
      stderr: "pipe",
      stdout: "pipe",
    });
    if (result.exitCode !== 0) {
      throw new Error(
        `subprocess failed (${result.exitCode}):\nSTDOUT: ${result.stdout.toString()}\nSTDERR: ${result.stderr.toString()}`,
      );
    }
  };

  runRuntimeCase(
    `
      const runtime = createRuntime({
        workers: {
          processOwner: () => {
            const inner = new InProcessOwnerWorker();
            return {
              get onmessage() { return inner.onmessage; },
              set onmessage(fn) { inner.onmessage = fn; },
              get onerror() { return inner.onerror; },
              set onerror(fn) { inner.onerror = fn; },
              postMessage(m) { inner.postMessage(m); },
              terminate() { inner.terminated = true; inner.service.stop(); },
            };
          },
        },
        processHost: (options) => {
          identities = options.identities;
          return (broker = new BrowserProcessBroker(options));
        },
      });
    `,
    `
      broker.processOwner(root.pid);
      const dropped = reserveDirectoryProcess(root, identities.pid(), root.pid, identities.job(), root.pid);
      stampDirectoryAdmission(root.directory);
      armDirectoryStampUnit(root.directory, dropped.slot, dropped.pid);
      member.stopped();

      let failed = false;
      try {
        await runtime.dispose();
      } catch {
        failed = true;
      }
      assert.equal(failed, true);
      assert.equal(broker.unendedMemoryGroups(), 1);
      assert.throws(() => createRuntime(), /live page runtime/);
      process.exit(0);
    `,
  );

  runRuntimeCase(
    `
      let failTerminate = true;
      let triggerClose;
      const runtime = createRuntime({
        workers: {
          processOwner: () => {
            const inner = new InProcessOwnerWorker();
            let closeCb;
            triggerClose = () => closeCb?.({ isTrusted: true });
            return {
              get onmessage() { return inner.onmessage; },
              set onmessage(fn) { inner.onmessage = fn; },
              get onerror() { return inner.onerror; },
              set onerror(fn) { inner.onerror = fn; },
              postMessage(m) { inner.postMessage(m); },
              addEventListener(type, cb) { if (type === "close") closeCb = cb; },
              removeEventListener() {},
              terminate() {
                if (failTerminate) throw new Error("transient terminate failure");
                inner.terminated = true;
                inner.service.stop();
                queueMicrotask(() => triggerClose?.());
              },
            };
          },
        },
        processHost: (options) => {
          identities = options.identities;
          return (broker = new BrowserProcessBroker(options));
        },
      });
    `,
    `
      broker.processOwner(root.pid);
      const dropped = reserveDirectoryProcess(root, identities.pid(), root.pid, identities.job(), root.pid);
      stampDirectoryAdmission(root.directory);
      armDirectoryStampUnit(root.directory, dropped.slot, dropped.pid);
      member.stopped();

      let firstFailed = false;
      try {
        await runtime.dispose();
      } catch {
        firstFailed = true;
      }
      assert.equal(firstFailed, true);
      assert.equal(broker.unendedMemoryGroups(), 1);
      assert.throws(() => createRuntime(), /live page runtime/);

      failTerminate = false;
      await runtime.dispose();
      assert.equal(broker.unendedMemoryGroups(), 0);
      await createRuntime().dispose();
    `,
  );

  runRuntimeCase(
    `
      const runtime = createRuntime({
        processHost: (options) => {
          identities = options.identities;
          return (broker = new BrowserProcessBroker(options));
        },
      });
    `,
    `
      const membership = Reflect.get(broker, "membership");
      const memoryGroups = Reflect.get(membership, "groups");
      const ownersMap = Reflect.get(memoryGroups, "groups");
      const groupOwner = Array.from(ownersMap.values())[0];
      const exits = Reflect.get(groupOwner, "exits");
      exits.add({ synthetic: "held-exit-proof" });

      member.stopped();
      const draining = Reflect.get(memoryGroups, "draining");
      assert.equal(draining.size, 1);
      assert.equal(broker.memoryGroups().length, 1);
      assert.equal(broker.unendedMemoryGroups(), 0);

      await runtime.dispose();
      await createRuntime().dispose();
    `,
  );
}, 30_000);

test("Gate 4: BrowserProcessBroker disposal (suspend + fence(false)) cleans a retained no-lifetime fallback without directory-only confirmation and seals memory groups", async () => {
  const controlled = createControlledOwnerWorker({ armed: true });
  const f = createBrokerFixture({ ownerSource: controlled.source });
  const { root, member } = await adoptGroupRoot(f);
  f.broker.processOwner(root.pid);

  // Force lifetime ticketing failure so the spawn enters admitNoLifetime().
  const images = Reflect.get(f.broker, "images") as {
    allocateLifetime: (directory: SharedArrayBuffer, pid: number) => never;
  };
  images.allocateLifetime = () => {
    throw new RangeError("shared memory budget exhausted");
  };

  let failDiscard = true;
  const discarded: unknown[] = [];
  const descriptors = Reflect.get(f.broker, "descriptors") as {
    discard: () => { discard(token: unknown): void };
  };
  const origDiscard = descriptors.discard.bind(descriptors);
  descriptors.discard = () => ({
    discard(token: unknown) {
      if (typeof token === "object" && token && "teardownToken" in token) {
        if (failDiscard) throw new Error("initial discard failed");
        discarded.push(token);
        return;
      }
      origDiscard().discard(token);
    },
  });

  const token = { teardownToken: true };
  const { childPid, raw, owners } = receiveSyntheticSpawn(f, root, {
    contextKey: 260,
    resources: [{ kind: "plain", token }],
  });
  await owners.receipts.admitted(childPid);
  expect(owners.receipts.knows(childPid)).toBe(true);
  expect(Atomics.load(raw, STAMP_WITNESS)).toBe(packedControl(childPid, 1));

  // Real broker disposal runs suspend() (closing admission & transport broker) before fence(false).
  failDiscard = false;
  member.stopped();
  const disposing = f.broker.dispose();
  await controlled.terminated();
  controlled.triggerClose();
  await disposing;

  expect(discarded).toContain(token);
  expect(owners.receipts.knows(childPid)).toBe(false);
  expect(f.broker.unendedMemoryGroups()).toBe(0);
  expect(Atomics.load(raw, STAMP_WITNESS)).toBe(packedControl(childPid, 0));
  expect(admissionActive(root.directory)).toBe(0n);
  expect(Atomics.load(raw, 78)).toBe(packedControl(childPid, 0));
  expect(Atomics.load(raw, 71)).toBe(packedControl(childPid, 0));
  expect(Atomics.load(raw, 72)).toBe(packedControl(childPid, 0));
  f.reservations.dispose();
});

for (const mode of ["non-command", "command-transfer", "disposal-during-stop"] as const) {
  test(`Gate 4: controller stop rejection after closed-root abandonment (${mode}) routes through finishAbandonedRejected() without stranding receipt or dropping stop error`, async () => {
    const f = createBrokerFixture({});
    const { root, member } = await adoptGroupRoot(f);
    member.stopped();

    const stopEntered = Promise.withResolvers<void>();
    const stopGate = Promise.withResolvers<void>();
    const stopFailure = new Error(`captured stop failed (${mode})`);

    const { childPid, raw, owners } = receiveSyntheticSpawn(f, root, {
      sourceImage: 999,
      attachment: true,
      commandTransfer: mode === "command-transfer",
      contextKey: 270,
      beforeReceive: (pid) => {
        f.broker.registerController(pid, {
          async stop() {
            stopEntered.resolve();
            await stopGate.promise;
            throw stopFailure;
          },
        });
      },
    });

    await stopEntered.promise;
    const noWorkerFinalizers = Reflect.get(f.broker, "noWorkerFinalizers") as Set<SpawnFinalizer>;
    const finalizer = Array.from(noWorkerFinalizers)[0];
    expect(finalizer).toBeDefined();
    expect(owners.receipts.knows(childPid)).toBe(true);
    expect(Atomics.load(raw, STAMP_WITNESS)).toBe(packedControl(childPid, 1));
    expect(admissionActive(root.directory)).toBe(1n);

    // Claim closed-root abandonment while the captured controller stop is held in flight.
    const fencing = owners.receipts.fence(true);
    expect(finalizer!.state).toBe("abandoned");
    expect(Atomics.load(raw, STAMP_WITNESS)).toBe(packedControl(childPid, 0));
    expect(admissionActive(root.directory)).toBe(0n);
    expect(Atomics.load(raw, 78)).toBe(packedControl(childPid, 0));

    let disposalPromise: Promise<void> | undefined;
    if (mode === "disposal-during-stop") {
      // Even if transport disposal runs while stop() is still held, it MUST NOT resolve
      // finalizer.done from descriptor discard alone and drop the pending stop error!
      disposalPromise = f.broker.dispose();
      await flushMicrotasks();
    }

    stopGate.resolve();
    await fencing;

    expect(owners.receipts.knows(childPid)).toBe(false);
    let doneError: unknown;
    try {
      await finalizer!.done;
    } catch (error) {
      doneError = error;
    }
    expect(doneError).toBe(stopFailure);

    const obsOwners = Reflect.get(f.broker, "observationOwners") as Map<
      number,
      NativeObservationOwner
    >;
    const controllers = Reflect.get(Reflect.get(f.broker, "controllers"), "registered") as Map<
      number,
      unknown
    >;
    expect(obsOwners.has(childPid)).toBe(true);
    expect(controllers.has(childPid)).toBe(true);
    expect(Atomics.load(raw, 78)).toBe(packedControl(childPid, 0));
    expect(Atomics.load(raw, 71)).toBe(packedControl(childPid, 0));
    expect(Atomics.load(raw, 72)).toBe(packedControl(childPid, 0));

    // Later broker disposal reports the retained physical stop failure and never confirms words 78/71/72.
    let disposalError: unknown;
    try {
      await (disposalPromise ?? f.broker.dispose());
    } catch (error) {
      disposalError = error;
    }
    expect(disposalError).toBeInstanceOf(AggregateError);
    expect((disposalError as AggregateError).errors).toContain(stopFailure);
    expect(Atomics.load(raw, 78)).toBe(packedControl(childPid, 0));
    expect(Atomics.load(raw, 71)).toBe(packedControl(childPid, 0));
    expect(Atomics.load(raw, 72)).toBe(packedControl(childPid, 0));
    f.reservations.dispose();
  });
}

async function expectUnconfirmedAbandonedDisposal(
  owners: OwnerRoots,
  childPid: number,
  raw: BigInt64Array,
  disposalPromise: Promise<void>,
): Promise<void> {
  expect(owners.receipts.knows(childPid)).toBe(false);
  expect(Atomics.load(raw, 78)).toBe(packedControl(childPid, 0));
  expect(Atomics.load(raw, 71)).toBe(packedControl(childPid, 0));
  expect(Atomics.load(raw, 72)).toBe(packedControl(childPid, 0));
  let disposalError: unknown;
  try {
    await disposalPromise;
  } catch (error) {
    disposalError = error;
  }
  expect(disposalError).toBeDefined();
}

for (const mode of ["fence-only", "fence-plus-discard", "discard-only-fence-ok"] as const) {
  test(`Gate 4 (P2): admitted no-Worker disposal leaves abandoned finalizer with ProcessRetirement until async quiescence fence settles (${mode})`, async () => {
    const fenceEntered = Promise.withResolvers<void>();
    const fenceGate = Promise.withResolvers<void>();
    const fenceError = new Error(`admitted quiescence fence failed (${mode})`);
    const discardError = new Error(`admitted disposal discard failed (${mode})`);
    const targetContextKey = 280;
    const baseFs = defaultTestFilesystem();
    const filesystem: ProcessFilesystem = {
      ...baseFs,
      async quiesce(identity) {
        if (identity.contextKey !== targetContextKey) return;
        fenceEntered.resolve();
        await fenceGate.promise;
        if (mode !== "discard-only-fence-ok") throw fenceError;
      },
    };
    const f = createBrokerFixture({ filesystem });
    const { root, member } = await adoptGroupRoot(f);
    member.stopped();

    if (mode !== "fence-only") {
      const descriptors = Reflect.get(f.broker, "descriptors") as {
        discard: () => { discard(token: unknown): void };
      };
      const origDiscard = descriptors.discard.bind(descriptors);
      descriptors.discard = () => ({
        discard(token: unknown) {
          if (typeof token === "object" && token && "failAdmittedDiscard" in token)
            throw discardError;
          origDiscard().discard(token);
        },
      });
    }

    const { childPid, raw, owners } = receiveSyntheticSpawn(f, root, {
      contextKey: targetContextKey,
      preselectExitCode: 0,
      resources:
        mode === "fence-only" ? [] : [{ kind: "plain", token: { failAdmittedDiscard: true } }],
    });

    await owners.receipts.admitted(childPid);
    await fenceEntered.promise;
    const noWorkerFinalizers = Reflect.get(f.broker, "noWorkerFinalizers") as Set<SpawnFinalizer>;
    const finalizer = Array.from(noWorkerFinalizers)[0];
    expect(finalizer).toBeDefined();
    expect(owners.receipts.knows(childPid)).toBe(true);
    expect(Atomics.load(raw, STAMP_WITNESS)).toBe(packedControl(childPid, 1));
    expect(admissionActive(root.directory)).toBe(1n);

    // Claim closed-root abandonment while ProcessRetirement awaits the async quiescence fence.
    await owners.receipts.fence(true);
    expect(finalizer!.state).toBe("abandoned");
    expect(owners.receipts.knows(childPid)).toBe(true);
    expect(Atomics.load(raw, STAMP_WITNESS)).toBe(packedControl(childPid, 0));
    expect(admissionActive(root.directory)).toBe(0n);
    expect(Atomics.load(raw, 78)).toBe(packedControl(childPid, 0));

    // Suspend/dispose transport BEFORE the pending fence settles: disposeBindingResources() MUST
    // NOT resolve finalizer.done early from descriptor discard alone.
    let doneSettled = false;
    let doneError: unknown;
    const observingDone = finalizer!.done.then(
      () => {
        doneSettled = true;
      },
      (error) => {
        doneSettled = true;
        doneError = error;
      },
    );
    const disposalPromise = f.broker.dispose();
    await flushMicrotasks();
    expect(doneSettled).toBe(false);
    expect(owners.receipts.knows(childPid)).toBe(true);

    // Release the held quiescence fence; ProcessRetirement settles abandonment with the real error(s).
    fenceGate.resolve();
    await observingDone;
    expect(doneSettled).toBe(true);
    if (mode === "fence-only") {
      expect(doneError).toBe(fenceError);
    } else if (mode === "discard-only-fence-ok") {
      expect(doneError).toBe(discardError);
    } else {
      expect(doneError).toBeInstanceOf(AggregateError);
      expect((doneError as AggregateError).errors).toContain(discardError);
      expect((doneError as AggregateError).errors).toContain(fenceError);
    }
    await expectUnconfirmedAbandonedDisposal(owners, childPid, raw, disposalPromise);
    f.reservations.dispose();
  });
}

test("Gate 4 (P2): admitted retirement fence waits for held rollback and discard before settling abandonment when host fence rejects first", async () => {
  const fenceEntered = Promise.withResolvers<void>();
  const fenceGate = Promise.withResolvers<void>();
  const fenceError = new Error("host fence rejected while rollback was still held");
  const discardError = new Error("late discard failed after host fence rejection");
  const targetContextKey = 285;
  const {
    filesystem: rollbackFs,
    entered: rollbackEntered,
    gate: rollbackGate,
  } = createHeldRollbackFilesystem();
  const filesystem: ProcessFilesystem = {
    ...rollbackFs,
    async quiesce(identity) {
      if (identity.contextKey !== targetContextKey) return;
      fenceEntered.resolve();
      await fenceGate.promise;
      throw fenceError;
    },
  };
  const f = createBrokerFixture({ filesystem });
  const { root, member } = await adoptGroupRoot(f);
  member.stopped();

  mockImportFailure(f.broker, "force admitted binding failure", (token) => {
    if (typeof token === "object" && token && "lateDiscardFail" in token) throw discardError;
  });

  const { childPid, raw, owners } = receiveSyntheticSpawn(f, root, {
    contextKey: targetContextKey,
    bindings: [{ fd: 3, reference: 0, rightsBase: 0n, rightsInheriting: 0n }],
    resources: [{ kind: "plain", token: { lateDiscardFail: true } }],
  });

  // Pause inside rejectAdmitted() -> rollbackAttach() while receipt admission is still in flight.
  await rollbackEntered.promise;
  const noWorkerFinalizers = Reflect.get(f.broker, "noWorkerFinalizers") as Set<SpawnFinalizer>;
  const finalizer = Array.from(noWorkerFinalizers)[0];
  expect(finalizer).toBeDefined();
  expect(owners.receipts.knows(childPid)).toBe(true);

  // Claim abandonment while rollbackAttach() is held; STAMP_WITNESS settles synchronously without confirming.
  const fencing = owners.receipts.fence(true);
  expect(finalizer!.state).toBe("abandoned");
  expect(Atomics.load(raw, STAMP_WITNESS)).toBe(packedControl(childPid, 0));
  expect(admissionActive(root.directory)).toBe(0n);

  let doneSettled = false;
  let doneError: unknown;
  const observingDone = finalizer!.done.then(
    () => {
      doneSettled = true;
    },
    (error) => {
      doneSettled = true;
      doneError = error;
    },
  );

  // Broker disposal starts ProcessRetirement -> quiescenceFence() joining host fence + admitted cleanup.
  const disposalPromise = f.broker.dispose();
  await fenceEntered.promise;

  // Reject the host fence FIRST while rollbackAttach() is still held: finalizer.done MUST stay pending!
  fenceGate.resolve();
  await flushMicrotasks();
  expect(doneSettled).toBe(false);
  expect(owners.receipts.knows(childPid)).toBe(true);
  expect(Atomics.load(raw, 78)).toBe(packedControl(childPid, 0));
  expect(Atomics.load(raw, 71)).toBe(packedControl(childPid, 0));
  expect(Atomics.load(raw, 72)).toBe(packedControl(childPid, 0));

  // Resume rollbackAttach() so rejectAdmitted() runs discard (which fails): finalizer.done settles
  // with BOTH original errors, removes the receipt, and never writes words 78/71/72.
  rollbackGate.resolve();
  await observingDone;
  await fencing;

  expect(doneSettled).toBe(true);
  expect(doneError).toBeInstanceOf(AggregateError);
  expect((doneError as AggregateError).errors).toContain(fenceError);
  expect((doneError as AggregateError).errors).toContain(discardError);
  await expectUnconfirmedAbandonedDisposal(owners, childPid, raw, disposalPromise);
  f.reservations.dispose();
});

test("Gate 4 (P2): reasonless host quiescence rejection while rollback is held still rejects abandoned finalizer", async () => {
  const fenceEntered = Promise.withResolvers<void>();
  const fenceGate = Promise.withResolvers<void>();
  const targetContextKey = 286;
  const {
    filesystem: rollbackFs,
    entered: rollbackEntered,
    gate: rollbackGate,
  } = createHeldRollbackFilesystem();
  const filesystem: ProcessFilesystem = {
    ...rollbackFs,
    async quiesce(identity) {
      if (identity.contextKey !== targetContextKey) return;
      fenceEntered.resolve();
      await fenceGate.promise;
      return Promise.reject();
    },
  };
  const f = createBrokerFixture({ filesystem });
  const { root, member } = await adoptGroupRoot(f);
  member.stopped();

  mockImportFailure(f.broker, "force admitted binding failure");

  const { childPid, raw, owners } = receiveSyntheticSpawn(f, root, {
    contextKey: targetContextKey,
    bindings: [{ fd: 3, reference: 0, rightsBase: 0n, rightsInheriting: 0n }],
    resources: [{ kind: "plain", token: { ok: true } }],
  });

  await rollbackEntered.promise;
  const noWorkerFinalizers = Reflect.get(f.broker, "noWorkerFinalizers") as Set<SpawnFinalizer>;
  const finalizer = Array.from(noWorkerFinalizers)[0];
  expect(finalizer).toBeDefined();

  const fencing = owners.receipts.fence(true);
  expect(finalizer!.state).toBe("abandoned");

  let doneSettled = false;
  let doneRejected = false;
  let doneError: unknown;
  const observingDone = finalizer!.done.then(
    () => {
      doneSettled = true;
    },
    (error) => {
      doneSettled = true;
      doneRejected = true;
      doneError = error;
    },
  );

  const disposalPromise = f.broker.dispose();
  await fenceEntered.promise;

  // Reasonless host fence rejection MUST NOT settle early or turn into fulfillment.
  fenceGate.resolve();
  await flushMicrotasks();
  expect(doneSettled).toBe(false);

  rollbackGate.resolve();
  await observingDone;
  await fencing;

  expect(doneSettled).toBe(true);
  expect(doneRejected).toBe(true);
  expect(doneError).toBeInstanceOf(Error);
  expect(owners.receipts.knows(childPid)).toBe(false);
  expect(Atomics.load(raw, 78)).toBe(packedControl(childPid, 0));
  expect(Atomics.load(raw, 71)).toBe(packedControl(childPid, 0));
  expect(Atomics.load(raw, 72)).toBe(packedControl(childPid, 0));
  let disposalRejected = false;
  try {
    await disposalPromise;
  } catch {
    disposalRejected = true;
  }
  expect(disposalRejected).toBe(true);
  f.reservations.dispose();
});
