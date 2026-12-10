import { expect, test } from "bun:test";
import { AttachmentJoins } from "../browser/process-broker/spawn-attachments.js";
import { SpawnReceipts } from "../browser/process-broker/spawn-receipts.js";
import {
  armDirectoryStampUnit,
  createDirectoryLifetime,
  stampDirectoryAdmission,
} from "../proc/directory.js";
import type { OwnerLaunchPayload } from "../proc/owner/spawn.js";
import { createWorkerProcessTransport } from "../proc/worker-client.js";
import type { SpawnReceipt } from "../proc/worker-broker.js";
import { revokeVfsIdentity } from "../vfs/runtime-bridge.js";
import { guestRequest, spawnableFilesystem } from "./owner-page-helpers.js";
import { PipeController, type PipeReservation } from "../proc/pipes.js";
import { createTestVfsIdentity } from "./vfs-test-fs.js";

test("a fence never refuses a waiter whose child registered before its receipt settled", async () => {
  const template = createTestVfsIdentity();
  const filesystem = spawnableFilesystem({
    connect() {
      throw new Error("unused");
    },
    revoke: revokeVfsIdentity,
    reap: revokeVfsIdentity,
    async quiesce() {},
  });
  let open = true;
  const registered = new Set<number>();
  // The receipt's settlement trails registration, as the broker's admission chain does.
  const settling = Promise.withResolvers<void>();
  // Awaited instead of polled, so a registration that never happens reaches the test timeout.
  const registration = Promise.withResolvers<void>();
  const errors: unknown[] = [];
  const receipts = new SpawnReceipts({
    filesystem,
    template: () => template,
    open: () => open,
    allocateLifetime: (directory, pid) => createDirectoryLifetime(directory, pid),
    admitPresetOutcome: async () => {},
    async admit(transport, _request, receipt: SpawnReceipt) {
      await receipt.attached;
      receipt.registered();
      registered.add(transport.pid);
      registration.resolve();
      // A hook run by the child's launch closes admission before the admission returns.
      open = false;
      await settling.promise;
    },
    executableName: (_parent, executable) => executable,
    remembers: () => false,
    registered: (pid) => open && registered.has(pid),
    // The payload carries no resources and no attachment: nothing joins and nothing binds.
    join: () => Promise.resolve(undefined),
    bindPipe() {
      throw new Error("unused");
    },
    releasePipe() {},
    releaseTtyTransfer() {},
    rollback: (_pid, staged) => staged.rollback(),
    handedOut: () => false,
    report: (error) => void errors.push(error),
  });
  const transport = createWorkerProcessTransport({ pid: 2 });
  stampDirectoryAdmission(transport.directory);
  const payload: OwnerLaunchPayload = {
    kind: "spawn",
    root: 1,
    transport,
    request: { executable: "fixture", argv: [], env: {}, cwd: "/", job: 0, fds: [] },
    contextKey: 2,
    cloned: false,
    parentContextKey: template.contextKey,
    parentCaller: template.caller,
    stamp: armDirectoryStampUnit(transport.directory, transport.slot, transport.pid),
    attachment: false,
    sourceImage: 1,
    id: 1,
  };
  // The owner's reply reached the embedder before the payload reached the page.
  const admitted = receipts.admitted(transport.pid).then(
    () => "admitted",
    (error: unknown) => (error as Error).message,
  );
  receipts.receive(payload);
  await registration.promise;
  const fencing = receipts.fence();
  // A refusal would already have settled by the next task; a join is still waiting.
  await new Promise((resolve) => setTimeout(resolve));
  settling.resolve();
  await fencing;
  expect(await admitted).toBe("admitted");
  expect(errors).toEqual([]);
  revokeVfsIdentity(template);
});

function receiptHostDefaults() {
  return {
    filesystem: {
      attachSpawned: async () => ({
        identity: {},
        kernelFds: [],
        publish() {},
        rollback: async () => {},
      }),
      exitSpawned: async () => {},
    } as never,
    template: () => ({}) as never,
    open: () => true,
    allocateLifetime: (directory: SharedArrayBuffer, childPid: number) =>
      createDirectoryLifetime(directory, childPid),
    admitPresetOutcome: async () => {},
    executableName: (_parent: number, executable: string) => executable,
    remembers: () => false,
    registered: () => false,
  };
}

test("a receipt whose second pipe bind throws closes the bound end and releases the raw reservation and TTY transfer", async () => {
  const transport = createWorkerProcessTransport({ capacity: 4 });
  const pid = transport.pid;
  const first: PipeReservation = { pipeId: "a", pid, mode: "read", slot: 0, incarnation: 1 };
  const second: PipeReservation = { pipeId: "b", pid, mode: "write", slot: 0, incarnation: 1 };
  transport.resources = [
    { kind: "pipe", reservation: first },
    { kind: "pipe", reservation: second },
    { kind: "tty", transferId: 9, slot: 0, generation: 1, endpointId: 3, role: "slave" },
  ];
  const released: PipeReservation[] = [];
  const releasedTtys: number[] = [];
  const reports: unknown[] = [];
  // The first end binds to a real endpoint, which the failed bind of the second must close.
  const pipe = new PipeController({ relay: "manual" });
  const bound = pipe.retain(pid, "read").handle();
  const receipts = new SpawnReceipts({
    ...receiptHostDefaults(),
    admit: async (_transport, _request, receipt) => {
      await receipt.attached;
    },
    join: async () => ({
      entries: [
        { kind: "pipe", fdflags: new SharedArrayBuffer(4) },
        { kind: "pipe", fdflags: new SharedArrayBuffer(4) },
        { kind: "tty", fdflags: new SharedArrayBuffer(4) },
      ],
    }),
    bindPipe: (reservation) => {
      // The second end's lifetime charge fails.
      if (reservation === second) throw new RangeError("shared memory budget exhausted");
      return bound;
    },
    releasePipe: (reservation) => void released.push(reservation),
    releaseTtyTransfer: (_root, transferId) => void releasedTtys.push(transferId),
    rollback: (_pid, staged) => staged.rollback(),
    handedOut: () => false,
    report: (error) => void reports.push(error),
  });
  stampDirectoryAdmission(transport.directory);
  receipts.receive({
    kind: "spawn",
    root: 1,
    transport,
    id: 1,
    sourceImage: 2,
    attachment: true,
    request: guestRequest,
    contextKey: 1000,
    cloned: false,
    parentContextKey: 1,
    parentCaller: {} as never,
    stamp: armDirectoryStampUnit(transport.directory, transport.slot, transport.pid),
  } as OwnerLaunchPayload);
  await receipts.admitted(pid).catch(() => {});
  const deadline = performance.now() + 2000;
  while (receipts.size > 0 && performance.now() < deadline) await Bun.sleep(1);
  expect(receipts.size).toBe(0);
  // Both halves of the cleanup: the bound end closed, the raw reservation and TTY transfer released.
  expect(new Int32Array(bound.lifetime)[0]).toBe(1);
  expect(released).toEqual([second]);
  expect(releasedTtys).toEqual([9]);
  expect(reports).toEqual([]);
  pipe.dispose();
});

test("an early refusal while attaching keeps raw reservations off the transport and skips bind", async () => {
  const transport = createWorkerProcessTransport({ capacity: 4 });
  const pid = transport.pid;
  const plain = { kind: "plain-test-token" };
  const reservation: PipeReservation = { pipeId: "p", pid, mode: "write", slot: 0, incarnation: 1 };
  transport.resources = [
    { kind: "plain", token: plain },
    { kind: "pipe", reservation },
  ];
  const attachGate = Promise.withResolvers<void>();
  const joinGate = Promise.withResolvers<void>();
  const released: PipeReservation[] = [];
  const reports: unknown[] = [];
  let bound = 0;
  let seenResources: unknown[] = [];
  const receipts = new SpawnReceipts({
    filesystem: {
      attachSpawned: async () => {
        await attachGate.promise;
        return {
          identity: {},
          kernelFds: [],
          publish() {},
          rollback: async () => {},
        };
      },
      exitSpawned: async () => {},
    } as never,
    template: () => ({}) as never,
    open: () => true,
    allocateLifetime: (directory, childPid) => createDirectoryLifetime(directory, childPid),
    admitPresetOutcome: async () => {},
    admit: async (child, _request, receipt) => {
      // Refused in the first admission turn before attach or join settle.
      const rolling = receipt.rollback();
      attachGate.resolve();
      await rolling;
      seenResources = Array.from(child.resources);
      throw new Error("command stopped");
    },
    executableName: (_parent, executable) => executable,
    remembers: () => false,
    registered: () => false,
    join: async () => {
      await joinGate.promise;
      return { entries: [null, { kind: "pipe", fdflags: new SharedArrayBuffer(4) }] };
    },
    bindPipe: () => {
      bound++;
      throw new Error("bind must not run after refusal");
    },
    releasePipe: (item) => void released.push(item),
    releaseTtyTransfer: () => {},
    rollback: (_pid, staged) => staged.rollback(),
    handedOut: () => false,
    report: (error) => void reports.push(error),
  });
  stampDirectoryAdmission(transport.directory);
  receipts.receive({
    kind: "spawn",
    root: 1,
    transport,
    id: 1,
    sourceImage: 2,
    attachment: true,
    request: guestRequest,
    contextKey: 1001,
    cloned: false,
    parentContextKey: 1,
    parentCaller: {} as never,
    stamp: armDirectoryStampUnit(transport.directory, transport.slot, transport.pid),
  } as OwnerLaunchPayload);
  await receipts.admitted(pid).catch(() => {});
  // Even if the attachment arrives after rollback, the refused receipt must not bind it.
  joinGate.resolve();
  await Bun.sleep(5);
  expect(seenResources).toEqual([plain]);
  expect(bound).toBe(0);
  expect(released).toEqual([reservation]);
  expect(reports).toEqual([]);
});

test("duplicate plain-attached receipts with held attachment settle through early refusal and fence", async () => {
  const reports: unknown[] = [];
  const joins = new AttachmentJoins({
    attachPipe: () => "accepted",
    rootLive: () => true,
    forward: () => {},
    announced: () => 0,
    attached: () => 1,
    published: () => 1,
    settlePorts: () => {},
    report: (error) => void reports.push(error),
  });
  const channel = new MessageChannel();
  joins.open(2, 1, channel.port1);
  const first = createWorkerProcessTransport({ capacity: 4, pid: 10 });
  const duplicate = createWorkerProcessTransport({ capacity: 4, pid: 11 });
  first.resources = [{ kind: "plain-attached" }];
  duplicate.resources = [{ kind: "plain-attached" }];
  const receipts = new SpawnReceipts({
    ...receiptHostDefaults(),
    admit: async (_child, _request, receipt) => {
      await receipt.rollback();
      throw new Error("refused");
    },
    join: (payload) => joins.payload(payload.sourceImage!, payload.id!, payload.attachment),
    bindPipe: () => {
      throw new Error("bind must not run");
    },
    releasePipe: () => {},
    releaseTtyTransfer: () => {},
    rollback: (_pid, staged) => staged.rollback(),
    handedOut: () => false,
    report: (error) => void reports.push(error),
  });
  const payload = (
    transport: ReturnType<typeof createWorkerProcessTransport>,
    contextKey: number,
  ) => {
    stampDirectoryAdmission(transport.directory);
    return {
      kind: "spawn",
      root: 1,
      transport,
      id: 1,
      sourceImage: 2,
      attachment: true,
      request: guestRequest,
      contextKey,
      cloned: false,
      parentContextKey: 1,
      parentCaller: {} as never,
      stamp: armDirectoryStampUnit(transport.directory, transport.slot, transport.pid),
    } as OwnerLaunchPayload;
  };
  receipts.receive(payload(first, 1001));
  receipts.receive(payload(duplicate, 1002));
  expect(receipts.receivedPids(1).has(first.pid)).toBe(true);
  expect(receipts.receivedPids(1).has(duplicate.pid)).toBe(true);
  joins.releaseAll(new Error("disposed"));
  await receipts.fence();
  channel.port2.close();
  expect(receipts.size).toBe(0);
  expect(receipts.receivedPids(1).size).toBe(0);
  expect(reports).toEqual([]);
});

test("admitNoLifetime releases prepared executable lease before awaiting a paused plain-attached join", async () => {
  const reports: unknown[] = [];
  const joinGate = Promise.withResolvers<undefined>();
  const joinEntered = Promise.withResolvers<void>();
  let leaseReleased = 0;
  const transport = createWorkerProcessTransport({ capacity: 4, pid: 12 });
  transport.resources = [{ kind: "plain-attached" }];
  stampDirectoryAdmission(transport.directory);
  const receipts = new SpawnReceipts({
    ...receiptHostDefaults(),
    allocateLifetime: () => {
      throw new RangeError("simulated shared-memory budget exhaustion");
    },
    admit: async () => {
      throw new Error("admit must not run without lifetime");
    },
    join: () => {
      joinEntered.resolve();
      return joinGate.promise;
    },
    bindPipe: () => {
      throw new Error("bind must not run");
    },
    releasePipe: () => {},
    releaseTtyTransfer: () => {},
    rollback: (_pid, staged) => staged.rollback(),
    handedOut: () => false,
    report: (error) => void reports.push(error),
    consumePreparedExecutable: () => ({
      kind: "module",
      module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
      adapter: "waffle-preview1",
      interruptible: true,
      lease: {
        path: "/bin/raw",
        fileIdentity: "tmp:1",
        contentVersion: "tmp:c:1",
        size: 8,
        prefix: new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
        retain() {},
        async readAll() {
          return new Uint8Array(0);
        },
        release() {
          leaseReleased++;
        },
      },
    }),
  });
  receipts.receive({
    kind: "spawn",
    root: 1,
    transport,
    id: 1,
    sourceImage: 2,
    attachment: true,
    request: guestRequest,
    contextKey: 1002,
    cloned: false,
    parentContextKey: 1,
    parentCaller: {} as never,
    stamp: armDirectoryStampUnit(transport.directory, transport.slot, transport.pid),
    forkExec: true,
  } as OwnerLaunchPayload);
  await joinEntered.promise;
  // Executable lease MUST be released while the plain-attached join is still paused!
  expect(leaseReleased).toBe(1);
  joinGate.resolve(undefined);
  await receipts.fence();
  expect(leaseReleased).toBe(1);
  expect(reports).toEqual([]);
});
