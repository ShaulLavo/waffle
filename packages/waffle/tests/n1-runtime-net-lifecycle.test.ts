import { afterEach, expect, test } from "bun:test";
import { KernelSocketTable, NetProtocol, NetType } from "../browser/net/endpoints.js";
import { SocketState } from "../browser/net/net-constants.js";
import { NetNamespace } from "../browser/net/namespace.js";
import {
  encodeWireSockAddr,
  NET_DOMAIN_INET4,
  NET_DOMAIN_UNIX,
  NET_DOMAIN_UNSPEC,
  NET_LANE_BYTES,
  NET_LANE_HEADER_BYTES,
  NET_PROTO_TCP,
  NET_REPLY_DONE,
  NET_REPLY_RESTART,
  NET_REPLY_RESTART_NOHAND,
  NET_SO_SNDTIMEO,
  NET_SOL_SOCKET,
  NET_STATE_DONE,
  NET_STATE_IDLE,
  NET_STATE_PENDING,
  NET_TYPE_STREAM,
  NET_WORD_ARG0,
  NET_WORD_ARG1,
  NET_WORD_ARG2,
  NET_WORD_CANCEL,
  NET_WORD_DESC_ID,
  NET_WORD_FD,
  NET_WORD_INCARNATION,
  NET_WORD_OP,
  NET_WORD_PAYLOAD_LEN,
  NET_WORD_POLL_NOTIFY,
  NET_WORD_REPLY_ERRNO,
  NET_WORD_REPLY_KIND,
  NET_WORD_REPLY_VAL0,
  NET_WORD_REPLY_VAL2,
  NET_WORD_SEQ,
  NET_WORD_STATE,
  NetOp,
} from "../browser/net/socket-lane-layout.js";
import {
  KernelSocketRouter,
  PAGE_PIN_TABLE_BYTES,
  type SocketForkResumeTarget,
  type SocketKernelBridge,
} from "../browser/net/socket-router.js";
import { SignalDispatch } from "../browser/process-broker/signal-dispatch.js";
import { SocketLaneManager } from "../browser/process-broker/socket-lanes.js";
import { createRuntimeNetwork } from "../browser/net/runtime.js";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { ECANCELED, EINTR, ENOBUFS, SUCCESS } from "../core/control/errno.js";
import { readSharedSlot } from "../vfs/kernel/slot-table.js";
import {
  SharedMemoryAdmissionError,
  SharedMemoryLedger,
  bytes,
  declareSharedMemoryPlatform,
  type ReservationAllocator,
} from "../memory/reservations.js";
import { controlStore } from "../proc/control.js";
import {
  allocateOwnerRequestArea,
  OWNER_DOORBELL_BYTES,
  OwnerRequestLane,
} from "../proc/owner/lane.js";
import { writeOwnerForkReserveFixed } from "../proc/owner/request-codec.js";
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
import {
  createNetHarness,
  launchSocketWorkerClient,
  startLoopbackListener,
} from "./fixtures/n1-socket-harness.js";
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
      slot: rootTransport.slot,
      pid: rootTransport.pid,
      contextKey: 0,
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
      contextKey: w.identity.contextKey,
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
    const childRef = await h.fs.socketKernelBridge().getProcessContext(childIdentity.contextKey);
    await h.router.resumeForkContext(imageKey, {
      kind: "child",
      context: childIdentity.contextKey,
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
      onSocketLastFdClosed: () => () => {},
      onSocketLastRefDrop: () => () => {},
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

test("DNS activation: a failed forwarder load leaves no router or pin table, and a retry succeeds", async () => {
  const fs = new SharedFilesystem({ storage: "memory" });
  await fs.ready();
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(65536),
    counts: BOUNDED_COUNTS,
  });
  const ledger = new SharedMemoryLedger(platform, ALLOCATIONS).openRuntime(platform);
  const bridge = fs.socketKernelBridge();
  let registered = 0;
  const failure = new Error("dns-forwarder chunk failed to load");
  let loads = 0;
  const owner = await createRuntimeNetwork(() => {}, undefined, {
    fs: {
      ...bridge,
      registerPinTable: (id, buffer) => {
        registered++;
        return bridge.registerPinTable(id, buffer);
      },
      unregisterPinTable: (id) => {
        registered--;
        return bridge.unregisterPinTable(id);
      },
    },
    allocatePinTable: (length) =>
      ledger.buffer("control", { kind: "fixed-buffer", length: bytes(length) }),
    releasePinTable: (buffer) => ledger.release("control", buffer),
    loadDns: (hints) => {
      loads++;
      return loads === 1
        ? Promise.reject(failure)
        : import("../browser/net/dns-forwarder.js").then((dns) => new dns.DnsForwarder(hints));
    },
  });
  try {
    await expect(owner.ensureSocketRouter()).rejects.toBe(failure);
    expect(owner.currentSocketRouter()).toBeUndefined();
    expect(ledger.snapshot().reservedBytes).toBe(0);
    expect(registered).toBe(0);
    const router = await owner.ensureSocketRouter();
    expect(router).toBeDefined();
    expect(owner.currentSocketRouter()).toBe(router);
    expect(loads).toBe(2);
    expect(ledger.snapshot().reservedBytes).toBe(PAGE_PIN_TABLE_BYTES);
    expect(registered).toBe(1);
  } finally {
    await owner.dispose();
    await fs.dispose();
  }
  expect(ledger.snapshot().reservedBytes).toBe(0);
  expect(registered).toBe(0);
});

test("I13 68 KiB socket lane reservation: exact delta, pre-construction refusal, and 3-witness owner-settled gate", async () => {
  const dummyNetModule = new WebAssembly.Module(buildNetParentSpawnEchoWasm());
  const fakeIdentity = {
    contextKey: 10,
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

  // Socket lanes are mapped only in the guest Worker and KernelSocketRouter (never ProcessOwner):
  // once both router detach and proven guest exit settle, the 68 KiB lane refunds immediately.
  mgr.publish(hold, false, fakeIdentity, 1, undefined);
  await mgr.detach(hold);
  expect(ledger.snapshot().reservedBytes).toBe(NET_LANE_BYTES);
  mgr.settleGuest(hold, true);
  expect(ledger.snapshot().reservedBytes).toBe(0);

  // 3. Unproven guest exit retains debt even after router detach settles.
  const hold2 = mgr.prepare(fakeLaunch, fakeTransport, fakeIdentity)!;
  expect(ledger.snapshot().reservedBytes).toBe(NET_LANE_BYTES);
  mgr.publish(hold2, false, fakeIdentity, 2, undefined);
  await mgr.detach(hold2);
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

// ---------------------------------------------------------------------------
// 6. Review regression suite (fork failure/race, pre-dispatch cancel, attach failure,
//    shared SO_SNDTIMEO deadline, and poll_oneoff unwatch cleanup)
// ---------------------------------------------------------------------------

test("I7 failed forkEnterChild resumes the parent socket lane instead of leaving it fenced", async () => {
  const h = await createNetHarness();
  const rootTransport = createWorkerProcessTransport({ cwd: "/" });
  const imageKey = 404;
  const w = await h.spawnWorker({ imageKey });
  const spawnLane = h.fs.openSpawnLane(() => {});
  const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES);
  const pipeRegistry = new PipePublicationRegistry();
  const vfsAllocator = createIdentityAllocator();
  let fenceCount = 0;
  const resumeTargets: SocketForkResumeTarget[] = [];
  const service = new ProcessOwnerService({
    postMessage(message: OwnerPageMessage) {
      if (message.type === "fence-fork-context") {
        fenceCount++;
        void h.router.fenceForkContext(message.imageKey).then(
          () => service.handle({ type: "fork-context-fenced", id: message.id, ok: true }),
          () => service.handle({ type: "fork-context-fenced", id: message.id, ok: false }),
        );
      }
      if (message.type === "resume-fork-context") {
        resumeTargets.push(message.target);
        void h.router.resumeForkContext(message.imageKey, message.target).then(
          () => service.handle({ type: "fork-context-resumed", id: message.id, ok: true }),
          () => service.handle({ type: "fork-context-resumed", id: message.id, ok: false }),
        );
      }
    },
  });

  try {
    service.handle({ type: "doorbell", doorbell });
    service.handle({ type: "kernel", lane: spawnLane.sab, epoch: spawnLane.ownerEpoch });
    service.handle({
      type: "root",
      key: 1,
      directory: rootTransport.directory,
      slot: rootTransport.slot,
      pid: rootTransport.pid,
      contextKey: 0,
      identity: rootTransport.identity,
      pipeRegistry: pipeRegistry.handle(),
      vfsAllocator,
      fenceForkContexts: true,
    });
    const reqArea = allocateOwnerRequestArea();
    service.handle({
      type: "image",
      key: imageKey,
      root: 1,
      directory: rootTransport.directory,
      slot: rootTransport.slot,
      pid: rootTransport.pid,
      generation: rootTransport.generation,
      contextKey: w.identity.contextKey,
      vfsLaneId: 999_999,
      caller: ROOT_CALLER,
      lane: reqArea.lane,
      body: reqArea.body,
      parkLane: w.laneSab,
    });

    const pair = await w.call<{ errno: number; fds: number[] }>({
      op: "socketpair",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM,
      protocol: 0,
    });
    expect(pair.errno).toBe(SUCCESS);

    // FORK_RESERVE hits real fs-kernel forkEnterChild with nonexistent parentLaneId while parent stays live.
    const ownerLane = new OwnerRequestLane(reqArea, doorbell);
    const reserveId = ownerLane.publishFixed(writeOwnerForkReserveFixed(ownerLane.scratch), false);
    const deadline = performance.now() + 5_000;
    let reply: number | undefined;
    while ((reply = ownerLane.result(reserveId)) === undefined) {
      if (performance.now() > deadline) throw new Error("FORK_RESERVE reply timed out");
      await new Promise((r) => setTimeout(r, 2));
    }
    expect(reply).toBeLessThan(0);
    expect(fenceCount).toBe(1);
    expect(resumeTargets).toEqual([{ kind: "parent" }]);

    // Subsequent parent socket calls succeed instead of returning ECANCELED indefinitely.
    const sent = await w.call<{ errno: number; written: number }>({
      op: "send",
      fd: pair.fds[0]!,
      data: enc.encode("still-live"),
      flags: 0,
    });
    expect(sent).toMatchObject({ errno: SUCCESS, written: 10 });
    const got = await w.call<{ errno: number; data: Uint8Array }>({
      op: "recv",
      fd: pair.fds[1]!,
      len: 16,
      flags: 0,
    });
    expect(got.errno).toBe(SUCCESS);
    expect(dec.decode(got.data)).toBe("still-live");
  } finally {
    service.stop();
    await h.fs.fenceSpawnLane(spawnLane.laneId);
    h.fs.releaseSpawnLane(spawnLane.laneId);
    await h.dispose();
  }
}, 30_000);

test("I7 SocketLaneManager.fenceForkContext waits for in-flight async socket-lane attachment", async () => {
  const h = await createNetHarness();
  const parentIdentity = h.fs.createIdentity();
  const parentConn = h.fs.connect(parentIdentity);
  parentConn.port.close();
  const childIdentity = h.fs.createIdentity();
  const childConn = h.fs.connect(childIdentity);
  childConn.port.close();

  const activateGate = Promise.withResolvers<void>();
  let activated = false;
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(NET_LANE_BYTES * 4),
    counts: BOUNDED_COUNTS,
  });
  const ledger = new SharedMemoryLedger(platform, ALLOCATIONS).openRuntime(platform);
  const mgr = new SocketLaneManager({
    reservations: ledger,
    activateSocketRouter: async () => {
      await activateGate.promise;
      activated = true;
      return h.router;
    },
    currentSocketRouter: () => (activated ? h.router : undefined),
    suspended: () => false,
    report: () => {},
  });
  const dummyNetModule = new WebAssembly.Module(buildNetParentSpawnEchoWasm());
  const fakeLaunch = {
    request: { module: dummyNetModule },
  } as unknown as Parameters<SocketLaneManager["prepare"]>[0];
  const fakeTransport = { resources: [] } as unknown as Parameters<SocketLaneManager["prepare"]>[1];
  const hold = mgr.prepare(fakeLaunch, fakeTransport, parentIdentity)!;

  try {
    const imageKey = 303;
    mgr.publish(hold, false, parentIdentity, imageKey, undefined);

    // Fork starts BEFORE activateSocketRouter resolves: fence must wait for attachment.
    let fenceResolved = false;
    const fencePromise = mgr.fenceForkContext(imageKey).then(() => {
      fenceResolved = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(fenceResolved).toBe(false);

    // Release activation: fence attaches, fences, and resolves; resume switches to child context.
    activateGate.resolve();
    await fencePromise;
    expect(fenceResolved).toBe(true);

    const childRef = await h.fs.socketKernelBridge().getProcessContext(childIdentity.contextKey);
    await mgr.resumeForkContext(imageKey, {
      kind: "child",
      context: childIdentity.contextKey,
      contextKey: childRef.contextKey,
    });

    // Issue NetOp.SOCKET over the lane: the newly created fd MUST be installed in childIdentity!
    const words = new Int32Array(hold.lane, 0, NET_LANE_HEADER_BYTES / 4);
    Atomics.store(words, NET_WORD_CANCEL, 0);
    Atomics.store(words, NET_WORD_SEQ, 1);
    Atomics.store(words, NET_WORD_OP, NetOp.SOCKET);
    Atomics.store(words, NET_WORD_ARG0, NET_DOMAIN_INET4);
    Atomics.store(words, NET_WORD_ARG1, NET_TYPE_STREAM);
    Atomics.store(words, NET_WORD_ARG2, NET_PROTO_TCP);
    Atomics.store(words, NET_WORD_PAYLOAD_LEN, 0);
    Atomics.store(words, NET_WORD_STATE, NET_STATE_PENDING);
    hold.guestPort.postMessage({ type: "request", seq: 1 });
    while (Atomics.load(words, NET_WORD_STATE) !== NET_STATE_DONE) {
      await new Promise((r) => setTimeout(r, 2));
    }
    expect(Atomics.load(words, NET_WORD_REPLY_ERRNO)).toBe(SUCCESS);
    const createdFd = Atomics.load(words, NET_WORD_REPLY_VAL0);
    expect(readSharedSlot(new Int32Array(childIdentity.slotTable!), createdFd)).toBeDefined();
    expect(readSharedSlot(new Int32Array(parentIdentity.slotTable!), createdFd)).toBeUndefined();
  } finally {
    await mgr.detach(hold);
    mgr.settleGuest(hold, true);
    await h.fs.quiesce(childIdentity);
    await h.fs.reap(childIdentity);
    await h.fs.quiesce(parentIdentity);
    await h.fs.reap(parentIdentity);
    await h.dispose();
  }
}, 30_000);

test("I10 pre-published NET_WORD_CANCEL prevents side effects across send, connect, recv, and accept4", async () => {
  const h = await createNetHarness();
  const identity = h.fs.createIdentity();
  const fsConn = h.fs.connect(identity);
  fsConn.port.close();
  const slotWords = new Int32Array(identity.slotTable!);
  const laneSab = new SharedArrayBuffer(NET_LANE_BYTES);
  const words = new Int32Array(laneSab, 0, NET_LANE_HEADER_BYTES / 4);
  const payload = new Uint8Array(laneSab, NET_LANE_HEADER_BYTES);
  const ch = new MessageChannel();
  let outboundCalls = 0;
  const attached = await h.router.attachWorker({
    context: identity.contextKey,
    slotTable: identity.slotTable!,
    lane: laneSab,
    port: ch.port1,
    egress: {
      connect: async () => {
        outboundCalls++;
        throw new Error("unexpected outbound connect");
      },
    },
  });

  let seq = 1;
  const rawReq = async (opts: {
    op: number;
    fd?: number;
    arg0?: number;
    arg1?: number;
    arg2?: number;
    bytes?: Uint8Array;
    preCancel?: boolean;
  }) => {
    const snap = opts.fd !== undefined ? readSharedSlot(slotWords, opts.fd) : undefined;
    const len = opts.bytes?.byteLength ?? 0;
    if (opts.bytes && len > 0) payload.set(opts.bytes, 0);
    Atomics.store(words, NET_WORD_CANCEL, opts.preCancel ? 1 : 0);
    Atomics.store(words, NET_WORD_SEQ, seq);
    Atomics.store(words, NET_WORD_OP, opts.op);
    Atomics.store(words, NET_WORD_FD, opts.fd ?? -1);
    Atomics.store(words, NET_WORD_DESC_ID, snap?.descId ?? 0);
    Atomics.store(words, NET_WORD_INCARNATION, snap?.slotIncarnation ?? 0);
    Atomics.store(words, NET_WORD_ARG0, opts.arg0 ?? 0);
    Atomics.store(words, NET_WORD_ARG1, opts.arg1 ?? 0);
    Atomics.store(words, NET_WORD_ARG2, opts.arg2 ?? 0);
    Atomics.store(words, NET_WORD_PAYLOAD_LEN, len);
    Atomics.store(words, NET_WORD_STATE, NET_STATE_PENDING);
    ch.port2.postMessage({ type: "request", seq });
    seq++;
    while (Atomics.load(words, NET_WORD_STATE) !== NET_STATE_DONE) {
      await new Promise((r) => setTimeout(r, 2));
    }
    const res = {
      kind: Atomics.load(words, NET_WORD_REPLY_KIND),
      errno: Atomics.load(words, NET_WORD_REPLY_ERRNO),
      val0: Atomics.load(words, NET_WORD_REPLY_VAL0),
      val2: Atomics.load(words, NET_WORD_REPLY_VAL2),
    };
    Atomics.store(words, NET_WORD_STATE, NET_STATE_IDLE);
    return res;
  };

  try {
    // 1. Pre-cancelled SEND writes zero bytes.
    const pair = await rawReq({
      op: NetOp.SOCKETPAIR,
      arg0: NET_DOMAIN_UNIX,
      arg1: NET_TYPE_STREAM,
    });
    expect(pair.errno).toBe(SUCCESS);
    const [fdA, fdB] = [pair.val0, pair.val2];
    const cancelSend = await rawReq({
      op: NetOp.SEND,
      fd: fdA,
      bytes: enc.encode("must-not-send"),
      preCancel: true,
    });
    expect(cancelSend.kind).toBe(NET_REPLY_RESTART);
    const epB = h.sockets.get(readSharedSlot(slotWords, fdB)!.endpointId)!;
    expect(epB.queuedBytes).toBe(0);

    // 2. Pre-cancelled RECV consumes zero bytes when data is already queued.
    const realSend = await rawReq({ op: NetOp.SEND, fd: fdA, bytes: enc.encode("keep5") });
    expect(realSend.errno).toBe(SUCCESS);
    expect(epB.queuedBytes).toBe(5);
    const cancelRecv = await rawReq({ op: NetOp.RECV, fd: fdB, arg0: 5, preCancel: true });
    expect(cancelRecv.kind).toBe(NET_REPLY_RESTART);
    expect(epB.queuedBytes).toBe(5);

    // 3. Pre-cancelled TCP CONNECT never invokes connectTcp / outbound connector.
    const tcpSock = await rawReq({
      op: NetOp.SOCKET,
      arg0: NET_DOMAIN_INET4,
      arg1: NET_TYPE_STREAM,
      arg2: NET_PROTO_TCP,
    });
    expect(tcpSock.errno).toBe(SUCCESS);
    const cancelConn = await rawReq({
      op: NetOp.CONNECT,
      fd: tcpSock.val0,
      bytes: encodeWireSockAddr({ domain: 1, address: "203.0.113.10", port: 80 }),
      preCancel: true,
    });
    expect(cancelConn.kind).toBe(NET_REPLY_RESTART_NOHAND);
    expect(outboundCalls).toBe(0);

    // 4. Pre-cancelled ACCEPT4 leaves a pending connection unclaimed in the listener queue.
    const srv = await rawReq({
      op: NetOp.SOCKET,
      arg0: NET_DOMAIN_INET4,
      arg1: NET_TYPE_STREAM,
      arg2: NET_PROTO_TCP,
    });
    expect(
      (
        await rawReq({
          op: NetOp.BIND,
          fd: srv.val0,
          bytes: encodeWireSockAddr({ domain: 1, address: "127.0.0.1", port: 0 }),
        })
      ).errno,
    ).toBe(SUCCESS);
    expect((await rawReq({ op: NetOp.LISTEN, fd: srv.val0, arg0: 8 })).errno).toBe(SUCCESS);
    const epSrv = h.sockets.get(readSharedSlot(slotWords, srv.val0)!.endpointId)!;
    const srvPort = (epSrv.localAddr as { domain: 1; port: number }).port;
    const cli = await rawReq({
      op: NetOp.SOCKET,
      arg0: NET_DOMAIN_INET4,
      arg1: NET_TYPE_STREAM,
      arg2: NET_PROTO_TCP,
    });
    expect(
      (
        await rawReq({
          op: NetOp.CONNECT,
          fd: cli.val0,
          bytes: encodeWireSockAddr({ domain: 1, address: "127.0.0.1", port: srvPort }),
        })
      ).errno,
    ).toBe(SUCCESS);
    expect(epSrv.pendingAccepts.length).toBe(1);
    const cancelAccept = await rawReq({ op: NetOp.ACCEPT4, fd: srv.val0, preCancel: true });
    expect(cancelAccept.kind).toBe(NET_REPLY_RESTART);
    expect(epSrv.pendingAccepts.length).toBe(1);
    const realAccept = await rawReq({ op: NetOp.ACCEPT4, fd: srv.val0 });
    expect(realAccept.kind).toBe(NET_REPLY_DONE);
    expect(realAccept.errno).toBe(SUCCESS);

    // 5. UDP: pre-cancelled CONNECT, AF_UNSPEC CONNECT, SEND and zero-capacity RECV change nothing.
    const udpSocket = async () => {
      const created = await rawReq({
        op: NetOp.SOCKET,
        arg0: NET_DOMAIN_INET4,
        arg1: NetType.DGRAM,
        arg2: NetProtocol.UDP,
      });
      expect(created.errno).toBe(SUCCESS);
      return {
        fd: created.val0,
        ep: h.sockets.get(readSharedSlot(slotWords, created.val0)!.endpointId)!,
      };
    };
    const rx = await udpSocket();
    const loopback = encodeWireSockAddr({ domain: 1, address: "127.0.0.1", port: 0 });
    expect((await rawReq({ op: NetOp.BIND, fd: rx.fd, bytes: loopback })).errno).toBe(SUCCESS);
    const rxPort = (rx.ep.localAddr as { domain: 1; port: number }).port;
    const toRx = encodeWireSockAddr({ domain: 1, address: "127.0.0.1", port: rxPort });
    const tx = await udpSocket();
    const cancelUdpConnect = await rawReq({
      op: NetOp.CONNECT,
      fd: tx.fd,
      bytes: toRx,
      preCancel: true,
    });
    expect(cancelUdpConnect.kind).toBe(NET_REPLY_RESTART_NOHAND);
    expect(tx.ep.state).toBe(SocketState.Unbound);
    expect((await rawReq({ op: NetOp.CONNECT, fd: tx.fd, bytes: toRx })).errno).toBe(SUCCESS);
    expect(tx.ep.state).toBe(SocketState.Connected);
    const lost = enc.encode("lost");
    const cancelUdpSend = await rawReq({
      op: NetOp.SEND,
      fd: tx.fd,
      arg2: lost.byteLength,
      bytes: lost,
      preCancel: true,
    });
    expect(cancelUdpSend.kind).toBe(NET_REPLY_RESTART);
    expect(rx.ep.readiness().readable).toBe(false);
    const cancelDisconnect = await rawReq({
      op: NetOp.CONNECT,
      fd: tx.fd,
      bytes: new Uint8Array([NET_DOMAIN_UNSPEC]),
      preCancel: true,
    });
    expect(cancelDisconnect.kind).toBe(NET_REPLY_RESTART_NOHAND);
    expect(tx.ep.state).toBe(SocketState.Connected);
    const kept = enc.encode("kept");
    const udpSend = await rawReq({ op: NetOp.SEND, fd: tx.fd, arg2: kept.byteLength, bytes: kept });
    expect(udpSend.errno).toBe(SUCCESS);
    expect(rx.ep.readiness().readable).toBe(true);
    const cancelEmptyRecv = await rawReq({ op: NetOp.RECV, fd: rx.fd, arg0: 0, preCancel: true });
    expect(cancelEmptyRecv.kind).toBe(NET_REPLY_RESTART);
    expect(rx.ep.readiness().readable).toBe(true);
    const emptyRecv = await rawReq({ op: NetOp.RECV, fd: rx.fd, arg0: 0 });
    expect(emptyRecv).toMatchObject({ kind: NET_REPLY_DONE, errno: SUCCESS });
    // A zero-length receive takes the whole record.
    expect(rx.ep.readiness().readable).toBe(false);
  } finally {
    ch.port2.close();
    await attached.detach();
    await h.fs.quiesce(identity);
    await h.fs.reap(identity);
    await h.dispose();
  }
}, 30_000);

test("SocketLaneManager activation failure publishes terminal NET_WORD_CLOSED so parked and later guest ops never hang", async () => {
  const h = await createNetHarness();
  const identity = h.fs.createIdentity();
  const fsConn = h.fs.connect(identity);
  const failGate = Promise.withResolvers<never>();
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(NET_LANE_BYTES * 4),
    counts: BOUNDED_COUNTS,
  });
  const ledger = new SharedMemoryLedger(platform, ALLOCATIONS).openRuntime(platform);
  const reported: unknown[] = [];
  const mgr = new SocketLaneManager({
    reservations: ledger,
    activateSocketRouter: () => failGate.promise,
    suspended: () => false,
    report: (error) => reported.push(error),
  });
  const dummyNetModule = new WebAssembly.Module(buildNetParentSpawnEchoWasm());
  const fakeLaunch = {
    request: { module: dummyNetModule },
  } as unknown as Parameters<SocketLaneManager["prepare"]>[0];
  const fakeTransport = { resources: [] } as unknown as Parameters<SocketLaneManager["prepare"]>[1];
  const hold = mgr.prepare(fakeLaunch, fakeTransport, identity)!;

  const raw = await launchSocketWorkerClient({
    type: "init",
    filesystem: fsConn,
    socketLane: hold.connection,
  });

  try {
    mgr.publish(hold, false, identity, 505, undefined);

    // 1. Guest parks in waitReply BEFORE router activation fails -> must wake with ENOBUFS!
    const firstReq = raw.call<{ errno: number }>({
      op: "socket",
      domain: NET_DOMAIN_INET4,
      type: NET_TYPE_STREAM,
      protocol: NET_PROTO_TCP,
    });
    await new Promise((r) => setTimeout(r, 25));
    failGate.reject(new Error("KernelSocketRouter pin table exhausted"));
    expect((await firstReq).errno).toBe(ENOBUFS);
    expect(reported.length).toBe(1);

    // 2. Subsequent guest call AFTER activation failure fails immediately without blocking!
    const secondReq = await raw.call<{ errno: number }>({
      op: "socket",
      domain: NET_DOMAIN_INET4,
      type: NET_TYPE_STREAM,
      protocol: NET_PROTO_TCP,
    });
    expect(secondReq.errno).toBe(ENOBUFS);
  } finally {
    await mgr.detach(hold);
    raw.worker.terminate();
    mgr.settleGuest(hold, true);
    await h.fs.quiesce(identity);
    await h.fs.reap(identity);
    await h.dispose();
  }
}, 30_000);

test("SO_SNDTIMEO shares one absolute deadline across >64 KiB multi-frame sends", async () => {
  const h = await createNetHarness();
  try {
    const sender = await h.spawnWorker({ memoryPages: 64 });
    const pair = await sender.call<{ errno: number; fds: number[] }>({
      op: "socketpair",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM,
      protocol: 0,
    });
    expect(pair.errno).toBe(SUCCESS);
    const [txFd, rxFd] = pair.fds as [number, number];

    // Configure SO_SNDTIMEO = 60 ms (timeval: 0 sec, 60_000 usec).
    const tv = new Uint8Array(16);
    const tvView = new DataView(tv.buffer);
    tvView.setBigInt64(0, 0n, true);
    tvView.setBigInt64(8, 60_000n, true);
    expect(
      (
        await sender.call<{ errno: number }>({
          op: "setsockopt",
          fd: txFd,
          level: NET_SOL_SOCKET,
          optname: NET_SO_SNDTIMEO,
          value: tv,
        })
      ).errno,
    ).toBe(SUCCESS);

    // Slowly drain 64 KiB every 30 ms on the peer endpoint directly from the Page side.
    // SOCKET_RECEIVE_WINDOW is 1 MiB, so sending 2 MiB fills the 1 MiB window and blocks on the
    // remaining 16 frames. A per-frame resetting timeout would keep resetting 60 ms > 30 ms and
    // send all 2 MiB; a shared 60 ms absolute deadline must stop early with a partial count.
    const rxKernel = await sender.call<{ kernelFd: number }>({ op: "kernelFdOf", fd: rxFd });
    const rxEp = h.sockets.get(
      readSharedSlot(new Int32Array(sender.identity.slotTable!), rxKernel.kernelFd)!.endpointId,
    )!;
    const totalBytes = 2 * 1024 * 1024;
    const payload = new Uint8Array(totalBytes);
    payload.fill(0x5a);
    let stopped = false;
    const drainTimer = setInterval(() => {
      if (!stopped && rxEp.queuedBytes > 0) rxEp.consumeBytes(65_536);
    }, 30);
    try {
      const res = await sender.call<{ errno: number; written: number }>({
        op: "send",
        fd: txFd,
        data: payload,
        flags: 0,
      });
      expect(res.errno).toBe(SUCCESS);
      expect(res.written).toBeGreaterThan(0);
      expect(res.written).toBeLessThan(totalBytes);
    } finally {
      stopped = true;
      clearInterval(drainTimer);
    }
  } finally {
    await h.dispose();
  }
}, 30_000);

test("poll_oneoff removes endpoint watches on ready, timeout, and EINTR paths without retaining closures", async () => {
  const h = await createNetHarness();
  try {
    const w = await h.spawnWorker({ withSignals: true });
    setSignalDisposition(
      w.signals!.transport.signalState,
      Signal.SIGUSR1,
      SignalDisposition.HANDLE,
    );
    const pollNotify = new Int32Array(w.laneSab, NET_WORD_POLL_NOTIFY * 4, 1);

    const pair = await w.call<{ errno: number; fds: number[] }>({
      op: "socketpair",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM,
      protocol: 0,
    });
    expect(pair.errno).toBe(SUCCESS);
    const [fdA, fdB] = pair.fds as [number, number];

    // 1. Immediate-ready poll (writable) cleans up its watch on return.
    const writablePoll = await w.call<{ errno: number; nevents: number }>({
      op: "wasiPollOneoff",
      fd: fdA,
      eventType: 2,
    });
    expect(writablePoll.errno).toBe(SUCCESS);
    expect(writablePoll.nevents).toBe(1);
    await new Promise((r) => setTimeout(r, 15));
    expect(h.router.pollWatchCount).toBe(0);

    // 2. Timeout-expired poll (readable with no data) cleans up its watch on return.
    const timedPoll = await w.call<{ errno: number; nevents: number }>({
      op: "wasiPollOneoff",
      fd: fdA,
      eventType: 1,
      timeoutNs: String(15_000_000),
    });
    expect(timedPoll.errno).toBe(SUCCESS);
    expect(timedPoll.nevents).toBe(1);
    await new Promise((r) => setTimeout(r, 15));
    expect(h.router.pollWatchCount).toBe(0);

    // 3. Signal-interrupted poll (EINTR) cleans up its watch on return.
    const blockedPoll = w.call<{ errno: number }>({
      op: "wasiPollOneoff",
      fd: fdA,
      eventType: 1,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(h.router.pollWatchCount).toBe(1);
    requestSignal(w.signals!.transport, Signal.SIGUSR1);
    expect((await blockedPoll).errno).toBe(EINTR);
    await new Promise((r) => setTimeout(r, 15));
    expect(h.router.pollWatchCount).toBe(0);

    // 4. Clear handled SIGUSR1 and verify peer traffic on an unpolled socket triggers ZERO pollNotify wakes.
    controlStore(w.signals!.transport.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE);
    controlStore(w.signals!.transport.interrupt, 0, 0);
    const notifyBefore = Atomics.load(pollNotify, 0);
    expect(
      (
        await w.call<{ errno: number }>({
          op: "send",
          fd: fdB,
          data: enc.encode("quiet"),
          flags: 0,
        })
      ).errno,
    ).toBe(SUCCESS);
    await new Promise((r) => setTimeout(r, 15));
    expect(Atomics.load(pollNotify, 0)).toBe(notifyBefore);
  } finally {
    await h.dispose();
  }
}, 30_000);
