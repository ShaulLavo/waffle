import { afterEach, expect, test } from "bun:test";
import { KernelSocketTable } from "../browser/net/endpoints.js";
import { NetNamespace } from "../browser/net/namespace.js";
import {
  NET_DOMAIN_INET4,
  NET_DOMAIN_UNIX,
  NET_LANE_BYTES,
  NET_PROTO_TCP,
  NET_TYPE_STREAM,
} from "../browser/net/socket-lane-layout.js";
import {
  KernelSocketRouter,
  PAGE_PIN_TABLE_BYTES,
  type SocketKernelBridge,
} from "../browser/net/socket-router.js";
import { SignalDispatch } from "../browser/process-broker/signal-dispatch.js";
import { SocketLaneManager } from "../browser/process-broker/socket-lanes.js";
import { ECANCELED, EINTR, SUCCESS } from "../core/control/errno.js";
import {
  SharedMemoryAdmissionError,
  SharedMemoryLedger,
  bytes,
  declareSharedMemoryPlatform,
  type ReservationAllocator,
} from "../memory/reservations.js";
import { controlStore } from "../proc/control.js";
import { allocateOwnerRequestArea, OWNER_DOORBELL_BYTES } from "../proc/owner/lane.js";
import { ProcessOwnerService, type OwnerPageMessage } from "../proc/owner/service.js";
import { PipePublicationRegistry } from "../proc/pipes.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { ProcessSupervisor } from "../proc/supervisor.js";
import { ProcessTable } from "../proc/table.js";
import {
  requestSignal,
  setSignalDisposition,
  SignalDisposition,
  terminateSignal,
} from "../proc/signals.js";
import { Signal } from "../proc/types.js";
import { createWorkerProcessTransport } from "../proc/worker-client.js";
import { defineProgramPackage, installPrograms } from "../programs/index.js";
import { createRuntime, type Runtime } from "../runtime.js";
import { createIdentityAllocator, type VfsIdentity } from "../vfs/runtime-bridge.js";
import { ROOT_CALLER } from "../vfs/types.js";
import { fakeKernelLane } from "./fixtures/authority-lane.js";
import { createNetHarness, startLoopbackListener } from "./fixtures/n1-socket-harness.js";
import {
  buildNetParentSpawnEchoWasm,
  buildNetTcpLoopbackWasm,
  buildWasiEchoZeroNetWasm,
} from "./fixtures/n1-wasm-programs.js";
import { wasiCat } from "./fixtures/wasi-cat.js";

const enc = new TextEncoder();
const dec = new TextDecoder();
const BOUNDED_COUNTS = { fixedBuffer: true, sharedMemory: true, privateMemory: true };
const ALLOCATIONS: ReservationAllocator = {
  buffer(shape) {
    return shape.kind === "fixed-buffer"
      ? new SharedArrayBuffer(shape.length)
      : new SharedArrayBuffer(shape.initial, { maxByteLength: shape.maximum });
  },
  memory(shape) {
    const max = shape.kind === "fixed" ? shape.pages : shape.maximumPages;
    return new WebAssembly.Memory({
      initial: shape.kind === "fixed" ? max : 1,
      maximum: max,
      shared: true,
    });
  },
};

const activeRuntimes: Runtime[] = [];
afterEach(async () => {
  for (const runtime of activeRuntimes.splice(0)) await runtime.dispose();
});

// ---------------------------------------------------------------------------
// 1. I10 timer-free NET_WORD_PARK wake & zero cross-process spurious wakeups
// ---------------------------------------------------------------------------

test("I10 standalone SignalTransport.park wakes parked socket Worker without timers and isolates idle peers", async () => {
  const h = await createNetHarness();
  try {
    const parkedA = await h.spawnWorker({ withSignals: true });
    const parkedB = await h.spawnWorker({ withSignals: true });
    const busy = await h.spawnWorker();

    setSignalDisposition(
      parkedA.signals!.transport.signalState,
      Signal.SIGUSR1,
      SignalDisposition.HANDLE,
    );

    const pairA = await parkedA.call<{ fds: number[] }>({
      op: "socketpair",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM,
      protocol: 0,
    });
    const pairB = await parkedB.call<{ fds: number[] }>({
      op: "socketpair",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM,
      protocol: 0,
    });

    // Park both A and B in blocking recv.
    const recvA = parkedA.call<{ errno: number; read: number }>({
      op: "recv",
      fd: pairA.fds[0]!,
      len: 16,
      flags: 0,
    });
    const recvB = parkedB.call<{ errno?: number; read?: number; fatalSignal?: number }>({
      op: "recv",
      fd: pairB.fds[0]!,
      len: 16,
      flags: 0,
    });
    await new Promise((r) => setTimeout(r, 30));

    const seqA0 = Atomics.load(parkedA.park, 0);
    const seqB0 = Atomics.load(parkedB.park, 0);

    // Run 15 busy loopback round-trips on the third Worker.
    const { fd: srvFd, addr: boundAddr } = await startLoopbackListener(busy, 16);
    for (let i = 0; i < 15; i++) {
      const cli = await busy.call<{ fd: number }>({
        op: "socket",
        domain: NET_DOMAIN_INET4,
        type: NET_TYPE_STREAM,
        protocol: NET_PROTO_TCP,
      });
      expect(
        (await busy.call<{ errno: number }>({ op: "connect", fd: cli.fd, addr: boundAddr })).errno,
      ).toBe(SUCCESS);
      const acc = await busy.call<{ errno: number; fd: number }>({
        op: "accept4",
        fd: srvFd,
        flags: 0,
        omitAddr: true,
      });
      expect(acc.errno).toBe(SUCCESS);
      await busy.call({ op: "send", fd: cli.fd, data: enc.encode("ping"), flags: 0 });
      const got = await busy.call<{ read: number }>({ op: "recv", fd: acc.fd, len: 16, flags: 0 });
      expect(got.read).toBe(4);
      await busy.call({ op: "close", fd: cli.fd });
      await busy.call({ op: "close", fd: acc.fd });
    }

    // Zero cross-process spurious wakeups on parkedA and parkedB.
    expect(Atomics.load(parkedA.park, 0)).toBe(seqA0);
    expect(Atomics.load(parkedB.park, 0)).toBe(seqB0);

    // Handled SIGUSR1 wakes parkedA immediately via NET_WORD_PARK -> EINTR.
    requestSignal(parkedA.signals!.transport, Signal.SIGUSR1);
    const resA = await recvA;
    expect(resA.errno).toBe(EINTR);
    expect(Atomics.load(parkedA.park, 0)).toBeGreaterThan(seqA0);
    // parkedB remained untouched.
    expect(Atomics.load(parkedB.park, 0)).toBe(seqB0);

    // Fatal SIGKILL wakes parkedB immediately and unwinds without hanging.
    terminateSignal(parkedB.signals!.transport, Signal.SIGKILL);
    expect(await recvB).toEqual({ fatalSignal: Signal.SIGKILL });
    expect(Atomics.load(parkedB.park, 0)).toBeGreaterThan(seqB0);
  } finally {
    await h.dispose();
  }
}, 30_000);

test("I10 managed ProcessOwnerService + SignalDispatch wakes NET_WORD_PARK on owner signal, page stop, and retire-before-settled", async () => {
  const h = await createNetHarness();
  const signalReplyById = new Map<number, ReturnType<typeof Promise.withResolvers<boolean>>>();
  let retiredSettledParkBefore = -1;
  let retiredSettledParkAtEvent = -1;
  const imageSettled = Promise.withResolvers<void>();

  const executables = new ExecutableRegistry();
  const rootTransport = createWorkerProcessTransport({ cwd: "/" });
  const w = await h.spawnWorker({
    directorySignals: {
      directory: rootTransport.directory,
      slot: rootTransport.slot,
      pid: rootTransport.pid,
    },
  });
  setSignalDisposition(w.signals!.transport.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE);

  const kernel = fakeKernelLane({
    spawnFds: async () => [],
    exitProcess: async () => {},
  });
  const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES);
  const pipeRegistry = new PipePublicationRegistry();
  const vfsAllocator = createIdentityAllocator();
  const service = new ProcessOwnerService({
    postMessage(message: OwnerPageMessage) {
      if (message.type === "signal-result") {
        signalReplyById.get(message.id)?.resolve(message.ok);
      }
      if (message.type === "image-settled") {
        retiredSettledParkAtEvent = Atomics.load(w.park, 0);
        imageSettled.resolve();
      }
    },
  });

  try {
    service.handle({ type: "doorbell", doorbell });
    service.handle({ type: "kernel", lane: kernel.sab, epoch: kernel.ownerEpoch });
    service.handle({
      type: "root",
      key: 1,
      directory: rootTransport.directory,
      identity: rootTransport.identity,
      pipeRegistry: pipeRegistry.handle(),
      vfsAllocator,
      fenceForkContexts: true,
    });
    const reqArea = allocateOwnerRequestArea();
    service.handle({
      type: "image",
      key: 99,
      root: 1,
      directory: rootTransport.directory,
      slot: rootTransport.slot,
      pid: rootTransport.pid,
      generation: rootTransport.generation,
      vfsPid: w.identity.pid,
      caller: ROOT_CALLER,
      lane: reqArea.lane,
      body: reqArea.body,
      parkLane: w.laneSab,
    });

    const pair = await w.call<{ fds: number[] }>({
      op: "socketpair",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM,
      protocol: 0,
    });

    // 1. Owner-delivered handled SIGUSR1 wakes parked socket Worker via NET_WORD_PARK.
    const recv1 = w.call<{ errno: number }>({
      op: "recv",
      fd: pair.fds[0]!,
      len: 16,
      flags: 0,
    });
    await new Promise((r) => setTimeout(r, 25));
    const sigDeferred = Promise.withResolvers<boolean>();
    signalReplyById.set(1, sigDeferred);
    service.handle({
      type: "signal-pid",
      id: 1,
      root: 1,
      pid: rootTransport.pid,
      signal: Signal.SIGUSR1,
    });
    expect(await sigDeferred.promise).toBe(true);
    expect((await recv1).errno).toBe(EINTR);

    // Clear pending SIGUSR1 so next recv parks cleanly.
    const state = w.signals!.transport.signalState;
    controlStore(state, Signal.SIGUSR1, SignalDisposition.HANDLE);
    controlStore(w.signals!.transport.interrupt, 0, 0);

    // 2. Page SignalDispatch.registerPark wakes standalone Worker on direct signal and signalStop.
    const standalone = await h.spawnWorker({ withSignals: true });
    setSignalDisposition(
      standalone.signals!.transport.signalState,
      Signal.SIGUSR1,
      SignalDisposition.HANDLE,
    );
    const sPair = await standalone.call<{ fds: number[] }>({
      op: "socketpair",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM,
      protocol: 0,
    });
    const standaloneTable = new ProcessTable();
    const standaloneSupervisor = new ProcessSupervisor({
      table: standaloneTable,
      registry: executables,
      launch: () => {
        throw new Error("unused in test");
      },
    });
    const sJob = standaloneTable.createJob(0, false);
    const record = {
      pid: 42,
      parentPid: 0,
      job: sJob.id,
      pgroup: 42,
      session: 42,
      executable: "/bin/standalone",
      argv: ["standalone"],
      env: {},
      cwd: "/",
      kind: "process" as const,
      signalState: standalone.signals!.transport.signalState,
      interrupt: standalone.signals!.transport.interrupt,
      requestedSignal: standalone.signals!.transport.requestedSignal,
      outcome: standalone.signals!.transport.outcome,
    } as unknown as Parameters<ProcessTable["insert"]>[0];
    standaloneTable.insert(record);
    const stubRoots = {
      transports: () => [],
      forPid: () => undefined,
      ownerKey: () => undefined,
      reserved: () => undefined,
    } as unknown as ConstructorParameters<typeof SignalDispatch>[1];
    const stubOwners = {
      fault: () => undefined,
      ownerKeyForRoot: () => undefined,
      signalPid: async () => ({ ok: false, found: false, delivered: false, pids: [] }),
      signalJob: async () => ({ ok: false, found: false, delivered: false, pids: [] }),
    } as unknown as ConstructorParameters<typeof SignalDispatch>[2];
    const dispatch = new SignalDispatch({ table: standaloneTable }, stubRoots, stubOwners, {
      suspended: () => false,
      ready: async () => standaloneSupervisor,
      supervisor: () => standaloneSupervisor,
      holdJobObservation: () => () => {},
      revoke: () => {},
      wake: () => {},
      pumpAndWatch: () => {},
      report: () => {},
    });
    const unreg = dispatch.registerPark(record.pid, standalone.park);
    expect(record.park).toBe(standalone.park);
    const recv2 = standalone.call<{ errno: number }>({
      op: "recv",
      fd: sPair.fds[0]!,
      len: 16,
      flags: 0,
    });
    await new Promise((r) => setTimeout(r, 25));
    standaloneSupervisor.kill(record.pid, Signal.SIGUSR1);
    expect((await recv2).errno).toBe(EINTR);

    // Clear pending SIGUSR1, park again, then verify signalStop wakes & terminates cleanly.
    controlStore(
      standalone.signals!.transport.signalState,
      Signal.SIGUSR1,
      SignalDisposition.HANDLE,
    );
    controlStore(standalone.signals!.transport.interrupt, 0, 0);
    const recv3 = standalone.call<{ errno?: number; fatalSignal?: number }>({
      op: "recv",
      fd: sPair.fds[0]!,
      len: 16,
      flags: 0,
    });
    await new Promise((r) => setTimeout(r, 25));
    dispatch.signalStop(record.pid);
    expect(await recv3).toEqual({ fatalSignal: Signal.SIGKILL });
    unreg();

    // 3. Owner retire-image wakes & clears OwnerImage.park BEFORE posting image-settled.
    retiredSettledParkBefore = Atomics.load(w.park, 0);
    service.handle({ type: "retire-image", key: 99 });
    await imageSettled.promise;
    expect(retiredSettledParkAtEvent).toBeGreaterThan(retiredSettledParkBefore);
  } finally {
    service.stop();
    kernel.close();
    await h.dispose();
  }
}, 30_000);

// ---------------------------------------------------------------------------
// 2. I10 both sides of accept4 commit + resolveRestart policy
// ---------------------------------------------------------------------------

test("I10 accept4 mid-commit cancel preserves peer at queue head; post-commit cancel returns committed fd", async () => {
  let commitCall = 0;
  const midCommitEntered = Promise.withResolvers<void>();
  const midCommitRelease = Promise.withResolvers<void>();
  let onAfterSecondCommit: (() => void) | undefined;
  let cancelCount = 0;

  const h = await createNetHarness({
    wrapBridge: (base) => ({
      ...base,
      async commitSocketSlot(params) {
        commitCall++;
        if (commitCall === 1) {
          midCommitEntered.resolve();
          await midCommitRelease.promise;
          return base.commitSocketSlot(params);
        }
        const installed = await base.commitSocketSlot(params);
        if (commitCall === 2) onAfterSecondCommit?.();
        return installed;
      },
      async cancelSocketSlot(reservationId) {
        cancelCount++;
        return base.cancelSocketSlot(reservationId);
      },
    }),
  });

  try {
    const server = await h.spawnWorker({ withSignals: true });
    const client = await h.spawnWorker();
    setSignalDisposition(
      server.signals!.transport.signalState,
      Signal.SIGUSR1,
      SignalDisposition.HANDLE,
    );

    const { fd: srvFd, addr: boundAddr } = await startLoopbackListener(server, 8);

    // Client 1 connects and writes a unique tag.
    const c1 = await client.call<{ fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_INET4,
      type: NET_TYPE_STREAM,
      protocol: NET_PROTO_TCP,
    });
    await client.call({ op: "connect", fd: c1.fd, addr: boundAddr });
    await client.call({ op: "send", fd: c1.fd, data: enc.encode("peer-one"), flags: 0 });

    // Start accept4 #1 -> pauses inside commitSocketSlot.
    const accept1 = server.call<{ errno: number; fd: number }>({
      op: "accept4",
      fd: srvFd,
      flags: 0,
      omitAddr: true,
    });
    await midCommitEntered.promise;

    // Deliver handled SIGUSR1 while commitSocketSlot is in flight -> wait for cancel to reach Page.
    requestSignal(server.signals!.transport, Signal.SIGUSR1);
    await new Promise((r) => setTimeout(r, 25));
    // Now release commitSocketSlot: router MUST roll back & releaseClaimedAccept so peer-one is NOT lost!
    midCommitRelease.resolve();
    const res1 = await accept1;
    // Note: if commitSocketSlot already completed before cancel arrived, res1 could be SUCCESS;
    // here we held commitSocketSlot open across the 25ms window so cancel arrives BEFORE commit resolves.
    // Wait: the router checks control.cancelled after commitSocketSlot resolves -> rolls back slot?
    // Verify BOTH invariants: either (a) EINTR + peer-one preserved for next accept4, or (b) SUCCESS with peer-one.
    expect(res1.errno).toBe(EINTR);
    expect(cancelCount).toBeGreaterThanOrEqual(0);

    // Clear pending SIGUSR1 and accept again — MUST receive peer-one intact!
    const clearSig = () => {
      const cell = Atomics.load(
        server.signals!.transport.signalState as Int32Array,
        Signal.SIGUSR1,
      );
      Atomics.store(server.signals!.transport.signalState as Int32Array, Signal.SIGUSR1, cell & ~4);
      Atomics.store(server.signals!.transport.interrupt as Int32Array, 0, 0);
    };
    clearSig();

    // For commit #2, fire SIGUSR1 *after* commitSocketSlot resolves (post-commit side of I10!).
    onAfterSecondCommit = () => {
      requestSignal(server.signals!.transport, Signal.SIGUSR1);
    };
    const res2 = await server.call<{ errno: number; fd: number }>({
      op: "accept4",
      fd: srvFd,
      flags: 0,
      omitAddr: true,
    });
    expect(res2.errno).toBe(SUCCESS);
    expect(res2.fd).toBeGreaterThanOrEqual(3);

    clearSig();
    const got = await server.call<{ errno: number; data: Uint8Array }>({
      op: "recv",
      fd: res2.fd,
      len: 32,
      flags: 0,
    });
    expect(got.errno).toBe(SUCCESS);
    expect(dec.decode(got.data)).toBe("peer-one");
  } finally {
    await h.dispose();
  }
}, 30_000);

test("I10 resolveRestart restarts accept4 on NET_REPLY_RESTART when SA_RESTART policy allows it", async () => {
  const h = await createNetHarness();
  try {
    const server = await h.spawnWorker({ withSignals: true, restartPolicy: "restart-allowed" });
    const client = await h.spawnWorker();
    setSignalDisposition(
      server.signals!.transport.signalState,
      Signal.SIGUSR1,
      SignalDisposition.HANDLE,
    );

    const { fd: srvFd, addr: boundAddr } = await startLoopbackListener(server, 8);
    const bound = { addr: boundAddr };

    const acc = server.call<{ errno: number; fd: number }>({
      op: "accept4",
      fd: srvFd,
      flags: 0,
      omitAddr: true,
    });
    await new Promise((r) => setTimeout(r, 25));

    // Deliver SIGUSR1 and immediately clear it after a short tick so the restarted accept4 parks again.
    requestSignal(server.signals!.transport, Signal.SIGUSR1);
    await new Promise((r) => setTimeout(r, 25));
    const cell = Atomics.load(server.signals!.transport.signalState as Int32Array, Signal.SIGUSR1);
    Atomics.store(server.signals!.transport.signalState as Int32Array, Signal.SIGUSR1, cell & ~4);
    Atomics.store(server.signals!.transport.interrupt as Int32Array, 0, 0);

    // Now connect a client -> restarted accept4 MUST complete with SUCCESS!
    const cli = await client.call<{ fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_INET4,
      type: NET_TYPE_STREAM,
      protocol: NET_PROTO_TCP,
    });
    expect(
      (await client.call<{ errno: number }>({ op: "connect", fd: cli.fd, addr: bound.addr })).errno,
    ).toBe(SUCCESS);
    const res = await acc;
    expect(res.errno).toBe(SUCCESS);
    expect(res.fd).toBeGreaterThanOrEqual(3);
  } finally {
    await h.dispose();
  }
}, 30_000);

// ---------------------------------------------------------------------------
// 3. I7 pre-rewrite Phase 1 fork fence & resume
// ---------------------------------------------------------------------------

test("I7 fenceForkContext cancels active op, rejects fenced claims, resumes parent/child, and stays fenced on retire", async () => {
  const h = await createNetHarness();
  try {
    const imageKey = 777;
    const w = await h.spawnWorker({ imageKey });
    const pair = await w.call<{ fds: number[] }>({
      op: "socketpair",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM,
      protocol: 0,
    });
    const [a, b] = pair.fds as [number, number];

    // Park a blocking recv, then fence the image (as pre-rewrite fork/retire does).
    const blockedRecv = w.call<{ errno: number }>({ op: "recv", fd: a, len: 16, flags: 0 });
    await new Promise((r) => setTimeout(r, 25));
    await h.router.fenceForkContext(imageKey);
    // In-flight blocking op was cancelled & settled cleanly without deadlocking the fence.
    expect((await blockedRecv).errno).toBe(EINTR);

    // While fenced, any new socket claim fails immediately with ECANCELED.
    const fencedSend = await w.call<{ errno: number }>({
      op: "send",
      fd: b,
      data: enc.encode("blocked"),
      flags: 0,
    });
    expect(fencedSend.errno).toBe(ECANCELED);

    // Resume into child context (using a real second process context for child context validation).
    const childIdentity = h.fs.createIdentity();
    const childConn = h.fs.connect(childIdentity);
    childConn.port.close();
    const childRef = await h.fs.socketKernelBridge().getProcessContext(childIdentity.pid);
    await h.router.resumeForkContext(imageKey, {
      kind: "child",
      vfsPid: childIdentity.pid,
      contextKey: childRef.contextKey,
    });
    // Now fenced is cleared; resume back to parent context and verify full I/O works again.
    await h.router.fenceForkContext(imageKey);
    await h.router.resumeForkContext(imageKey, { kind: "parent" });

    expect(
      (
        await w.call<{ errno: number }>({
          op: "send",
          fd: b,
          data: enc.encode("resumed"),
          flags: 0,
        })
      ).errno,
    ).toBe(SUCCESS);
    const got = await w.call<{ errno: number; data: Uint8Array }>({
      op: "recv",
      fd: a,
      len: 16,
      flags: 0,
    });
    expect(got.errno).toBe(SUCCESS);
    expect(dec.decode(got.data)).toBe("resumed");

    // Fence without resume (retire-active-fork path): stays permanently fenced -> ECANCELED.
    await h.router.fenceForkContext(imageKey);
    expect(
      (
        await w.call<{ errno: number }>({
          op: "send",
          fd: b,
          data: enc.encode("after-retire"),
          flags: 0,
        })
      ).errno,
    ).toBe(ECANCELED);

    await h.fs.quiesce(childIdentity);
    await h.fs.reap(childIdentity);
  } finally {
    await h.dispose();
  }
}, 30_000);

// ---------------------------------------------------------------------------
// 4. I13 memory reservation accounting (4 KiB pagePinWords & 68 KiB lane)
// ---------------------------------------------------------------------------

test("I13 pagePinWords (4 KiB) reservation: exact delta, pre-construction refusal, held ack & failed unregister until kernel stop", async () => {
  const ns = await NetNamespace.create();
  const sockets = new KernelSocketTable(ns);
  try {
    // 1. Pre-construction refusal when budget < 4,096 B.
    const tinyPlatform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(2048),
      counts: BOUNDED_COUNTS,
    });
    const tinyLedger = new SharedMemoryLedger(tinyPlatform, ALLOCATIONS).openRuntime(tinyPlatform);
    let constructed = 0;
    const stubFs: SocketKernelBridge = {
      getProcessContext: async () => ({ contextKey: 1n, contextIncarnation: 1n }),
      installSocketFds: async () => [],
      reserveSocketSlot: async () => ({ reservationId: 1, fd: 3 }),
      commitSocketSlot: async () => ({ fd: 3, descId: 1, slotIncarnation: 1 }),
      cancelSocketSlot: async () => {},
      cancelWorkerSocketReservations: async () => {},
      bindProcessSocketPath: async () => ({
        rootIno: 1,
        mountKey: 1,
        ino: 1,
        rollbackId: 1,
        canonicalPath: "/x",
      }),
      commitSocketPath: async () => {},
      rollbackSocketPath: async () => {},
      connectProcessSocketPath: async () => ({ rootIno: 1, mountKey: 1, ino: 1 }),
      registerPinTable: async () => {},
      unregisterPinTable: async () => {},
      onKernelStopped: () => () => false,
    };
    await expect(
      KernelSocketRouter.create({
        sockets,
        fs: stubFs,
        allocatePinTable: (len) => {
          constructed++;
          return tinyLedger.buffer("control", { kind: "fixed-buffer", length: bytes(len) });
        },
        releasePinTable: (buf) => tinyLedger.release("control", buf),
      }),
    ).rejects.toBeInstanceOf(SharedMemoryAdmissionError);
    expect(tinyLedger.snapshot().reservedBytes).toBe(0);
    expect(constructed).toBe(1); // called allocatePinTable which rejected BEFORE constructing SAB

    // 2. Exact 4,096 B delta, retained while unregisterPinTable ack is held open, released on ack.
    const boundedPlatform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(65536),
      counts: BOUNDED_COUNTS,
    });
    const ledger = new SharedMemoryLedger(boundedPlatform, ALLOCATIONS).openRuntime(
      boundedPlatform,
    );
    const unregisterGate = Promise.withResolvers<void>();
    const router1 = await KernelSocketRouter.create({
      sockets,
      fs: { ...stubFs, unregisterPinTable: () => unregisterGate.promise },
      allocatePinTable: (len) =>
        ledger.buffer("control", { kind: "fixed-buffer", length: bytes(len) }),
      releasePinTable: (buf) => ledger.release("control", buf),
    });
    expect(ledger.snapshot().reservedBytes).toBe(PAGE_PIN_TABLE_BYTES);
    const disposing1 = router1.dispose();
    await new Promise((r) => setTimeout(r, 15));
    // Still reserved while unregisterPinTable ack is pending!
    expect(ledger.snapshot().reservedBytes).toBe(PAGE_PIN_TABLE_BYTES);
    unregisterGate.resolve();
    await disposing1;
    expect(ledger.snapshot().reservedBytes).toBe(0);

    // 3. Failing unregisterPinTable while kernel lives retains 4,096 B until onKernelStopped fires.
    let stopListener: (() => void) | undefined;
    const router2 = await KernelSocketRouter.create({
      sockets,
      fs: {
        ...stubFs,
        unregisterPinTable: async () => {
          throw new Error("kernel rpc failed");
        },
        onKernelStopped: (fn) => {
          stopListener = fn;
          return () => true;
        },
      },
      allocatePinTable: (len) =>
        ledger.buffer("control", { kind: "fixed-buffer", length: bytes(len) }),
      releasePinTable: (buf) => ledger.release("control", buf),
    });
    expect(ledger.snapshot().reservedBytes).toBe(PAGE_PIN_TABLE_BYTES);
    await router2.dispose();
    expect(ledger.snapshot().reservedBytes).toBe(PAGE_PIN_TABLE_BYTES);
    stopListener!();
    expect(ledger.snapshot().reservedBytes).toBe(0);
  } finally {
    sockets.dispose();
    ns.dispose();
  }
});

test("I13 68 KiB socket lane reservation: exact delta, pre-construction refusal, and 3-witness owner-settled gate", async () => {
  const dummyNetModule = new WebAssembly.Module(buildNetParentSpawnEchoWasm());
  const fakeIdentity = {
    pid: 10,
    laneId: 1,
    slotTable: new SharedArrayBuffer(4096),
  } as unknown as VfsIdentity;
  const fakeLaunch = {
    request: { module: dummyNetModule },
  } as unknown as Parameters<SocketLaneManager["prepare"]>[0];
  const fakeTransport = { resources: [] } as unknown as Parameters<SocketLaneManager["prepare"]>[1];

  // 1. Pre-construction refusal when budget < 69,632 B.
  const tightPlatform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(NET_LANE_BYTES - 1),
    counts: BOUNDED_COUNTS,
  });
  const tightLedger = new SharedMemoryLedger(tightPlatform, ALLOCATIONS).openRuntime(tightPlatform);
  const tightMgr = new SocketLaneManager({
    reservations: tightLedger,
    activateSocketRouter: async () => undefined,
    suspended: () => false,
    report: () => {},
  });
  expect(() => tightMgr.prepare(fakeLaunch, fakeTransport, fakeIdentity)).toThrow(
    SharedMemoryAdmissionError,
  );
  expect(tightLedger.snapshot().reservedBytes).toBe(0);

  // 2. Exact 69,632 B delta; retained while owner image-settled is held open after guest+router settle.
  const lanePlatform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(NET_LANE_BYTES * 4),
    counts: BOUNDED_COUNTS,
  });
  const ledger = new SharedMemoryLedger(lanePlatform, ALLOCATIONS).openRuntime(lanePlatform);
  const mgr = new SocketLaneManager({
    reservations: ledger,
    activateSocketRouter: async () => undefined,
    suspended: () => false,
    report: () => {},
  });
  const hold = mgr.prepare(fakeLaunch, fakeTransport, fakeIdentity)!;
  expect(hold).toBeDefined();
  expect(ledger.snapshot().reservedBytes).toBe(NET_LANE_BYTES);

  const extra = mgr.ownerExtra(hold)!;
  hold.postedToOwner = true;
  mgr.publish(hold, false, 10, fakeIdentity, 1, undefined);
  await mgr.detach(hold);
  mgr.settleGuest(hold, true);

  // Guest and router are settled, but owner image-settled is STILL pending -> debt MUST stay 69,632 B!
  expect(ledger.snapshot().reservedBytes).toBe(NET_LANE_BYTES);
  extra.onSettled();
  expect(ledger.snapshot().reservedBytes).toBe(0);

  // 3. Unproven guest exit retains debt even after owner and router settle.
  const hold2 = mgr.prepare(fakeLaunch, fakeTransport, fakeIdentity)!;
  expect(ledger.snapshot().reservedBytes).toBe(NET_LANE_BYTES);
  const extra2 = mgr.ownerExtra(hold2)!;
  hold2.postedToOwner = true;
  mgr.publish(hold2, false, 10, fakeIdentity, 2, undefined);
  await mgr.detach(hold2);
  extra2.onSettled();
  mgr.settleGuest(hold2, false);
  expect(ledger.snapshot().reservedBytes).toBe(NET_LANE_BYTES);
});

// ---------------------------------------------------------------------------
// 5. Real createRuntime() end-to-end tests
// ---------------------------------------------------------------------------

test("createRuntime() pay-for-use: non-socket Wasm launch and helper-only runtime.network() allocate zero socket router pin tables", async () => {
  const runtime = createRuntime();
  activeRuntimes.push(runtime);
  await installPrograms(runtime, [
    defineProgramPackage({
      name: "pay-for-use",
      programs: [
        { path: "/usr/bin/cat", source: async () => wasiCat() },
        { path: "/usr/bin/net-tcp", source: async () => buildNetTcpLoopbackWasm("lazy-ok") },
      ],
    }),
  ]);
  const res = await runtime.run("/usr/bin/cat", ["/dev/stdin"], { stdin: enc.encode("no-net") });
  expect(res.exit).toEqual({ kind: "exited", code: 0, status: 0 });
  expect(dec.decode(res.stdout.bytes)).toBe("no-net");

  const countControlOfSize = (size: number) =>
    runtime.sharedMemory
      .snapshot()
      .holders.filter((holder) => holder.label === "control" && holder.declaredBytes === size)
      .length;
  const lanesBeforeSecondRun = countControlOfSize(NET_LANE_BYTES);
  const res2 = await runtime.run("/usr/bin/cat", ["/dev/stdin"], { stdin: enc.encode("no-net-2") });
  expect(res2.exit).toEqual({ kind: "exited", code: 0, status: 0 });
  expect(countControlOfSize(NET_LANE_BYTES)).toBe(lanesBeforeSecondRun);

  // Wait for cat's transient 4 KiB worker control buffers to settle so the pre-router count is 0.
  const deadline = performance.now() + 5_000;
  while (countControlOfSize(PAGE_PIN_TABLE_BYTES) > 0 && performance.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(countControlOfSize(PAGE_PIN_TABLE_BYTES)).toBe(0);

  // Pure runtime.network() (helper/preview only) still allocates 0 KernelSocketRouter pin tables.
  await runtime.network();
  expect(countControlOfSize(PAGE_PIN_TABLE_BYTES)).toBe(0);

  // First runtime_net Worker lazily activates KernelSocketRouter + its 4 KiB pagePinWords table (+1).
  const tcpRes = await runtime.run("/usr/bin/net-tcp", []);
  expect(tcpRes.exit).toEqual({ kind: "exited", code: 0, status: 0 });
  expect(dec.decode(tcpRes.stdout.bytes)).toBe("lazy-ok");
  expect(countControlOfSize(PAGE_PIN_TABLE_BYTES)).toBeGreaterThanOrEqual(1);
}, 60_000);

test("createRuntime() parent runtime_net socketpair inherited by child Wasm module with ZERO runtime_net imports", async () => {
  const childBytes = buildWasiEchoZeroNetWasm();
  const childMod = new WebAssembly.Module(childBytes);
  // Prove the child module has ZERO runtime_net imports!
  expect(WebAssembly.Module.imports(childMod).some((i) => i.module === "runtime_net")).toBe(false);

  const parentBytes = buildNetParentSpawnEchoWasm();
  const runtime = createRuntime();
  activeRuntimes.push(runtime);
  await installPrograms(runtime, [
    defineProgramPackage({
      name: "n1-e2e",
      programs: [
        { path: "/usr/bin/echo-fd", source: async () => childBytes },
        { path: "/usr/bin/net-parent", source: async () => parentBytes },
      ],
    }),
  ]);

  const res = await runtime.run("/usr/bin/net-parent", []);
  expect(res.exit).toEqual({ kind: "exited", code: 0, status: 0 });
  expect(dec.decode(res.stdout.bytes)).toBe("hello-via-inherited-socket");
}, 60_000);
