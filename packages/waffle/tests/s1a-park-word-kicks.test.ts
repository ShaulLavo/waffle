import { afterEach, describe, expect, test } from "bun:test";
import { PARK_LANE_BYTES } from "../core/control/park-lane.ts";
import { Wasi } from "../core/wasi.js";
import { DescriptorTable, type Stream } from "../core/descriptors.js";
import { RIGHTS_ALL } from "../core/rights.js";
import {
  bytes,
  declareSharedMemoryPlatform,
  SharedMemoryAdmissionError,
  SharedMemoryLedger,
  type RuntimeReservations,
} from "../memory/reservations.js";
import type { RuntimeWorkerRequest } from "../browser/worker.js";
import type { SharedLinkPlan } from "../link/index.js";
import {
  registerOwnerWithThreadPark,
  subscribeVfsRuntimeHooks,
  ThreadParkHold,
  ThreadParkManager,
} from "../browser/process-broker/thread-park.js";
import { ProcessOwnerHost } from "../browser/process-broker/process-owner.js";
import {
  KernelSocketEndpoint,
  KernelSocketTable,
  NetDomain,
  NetProtocol,
  NetType,
} from "../browser/net/endpoints.js";
import { NetNamespace } from "../browser/net/namespace.js";
import {
  encodeWireSockAddr,
  NET_DOMAIN_INET4,
  NET_LANE_HEADER_BYTES,
  NET_PROTO_TCP,
  NET_TYPE_STREAM,
  NET_WORD_CLOSED,
} from "../browser/net/socket-lane-layout.js";
import { ProcessABI } from "../proc/abi.js";
import { PollKind } from "../proc/abi/poll.js";
import { controlLoad, controlStore } from "../proc/control.js";
import { attachPipeEndpoint, PipeController, PipePublicationRegistry } from "../proc/pipes.js";
import { createRuntime } from "../runtime.js";
import { OwnerDoorbell } from "../proc/owner/doorbell.js";
import { KernelLaneLost, LaneKernel } from "../proc/owner/kernel-lane.js";
import {
  allocateOwnerRequestArea,
  OWNER_DOORBELL_BYTES,
  OWNER_DOORBELL_KICK_ARMED,
  OWNER_DOORBELL_SEQ,
  OwnerLaneView,
  OwnerRequestLane,
} from "../proc/owner/lane.js";
import { encodeOwnerSignalDisposition } from "../proc/owner/request-codec.js";
import { ProcessOwnerService } from "../proc/owner/service.js";
import { SequenceWait } from "../proc/owner/wake.js";
import {
  createLocalSignalTransport,
  setSignalDisposition,
  SignalDisposition,
  SIGNAL_PENDING,
} from "../proc/signals.js";
import { ProcessSupervisor } from "../proc/supervisor.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { ProcessErrno, ProcessError, Signal } from "../proc/types.js";
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.js";
import { TtyController } from "../proc/tty/controller.js";
import { allocateTtyTable } from "../proc/tty/table.js";
import { VfsEngine } from "../vfs/engine.js";
import { Errno } from "../vfs/errno.js";
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js";
import { VfsGuestClient } from "../vfs/transport/guest-client.js";
import { VfsKernelDispatcher } from "../vfs/transport/kernel-dispatcher.js";
import {
  LANE_TOTAL_BYTES,
  LaneState,
  VfsOwnerLostError,
  WORD_ATTACH_GENERATION,
  WORD_ERRNO,
  WORD_FRAME_LEN,
  WORD_KICK_ARMED,
  WORD_OWNER_EPOCH,
  WORD_REPLY_INCARNATION,
  WORD_REPLY_KICK_ARMED,
  WORD_REQUEST_INCARNATION,
  WORD_RES_HI,
  WORD_RES_LO,
  WORD_STATE,
  WORD_TARGET_GENERATION,
  WORD_WAIT_SEQ,
} from "../vfs/transport/lane-layout.js";
import { LaneSupervisor } from "../vfs/transport/supervisor.js";
import { encodeBytePath } from "../vfs/bytes.js";
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { NetConnectError, type NetOutboundStream } from "../browser/net/outbound.js";
import { groupLinkProgram } from "./fixtures/group-link-program.js";
import { createNetHarness } from "./fixtures/n1-socket-harness.js";
import { compileWat } from "./fixtures/stop-runtime.js";
import { guestModule } from "./fixtures/publication-wasm.js";

const cleanups: (() => void | Promise<void>)[] = [];
const ignoreError = () => {};

afterEach(async () => {
  for (const step of cleanups.splice(0).reverse()) await step();
});

async function waitUntil(check: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(`timed out: ${label}`);
    await Bun.sleep(2);
  }
}

/** Drop every already-armed `SequenceWait` native `waitAsync` notification until cleanup runs. */
function dropSequenceWaits(): void {
  const origWatch = SequenceWait.prototype.watch;
  SequenceWait.prototype.watch = function (expected: number, onChange: () => void) {
    void onChange;
    const array = Reflect.get(this, "array") as Int32Array;
    const index = Reflect.get(this, "index") as number;
    if (Atomics.load(array, index) !== expected) return undefined;
    return () => {};
  };
  cleanups.push(() => {
    SequenceWait.prototype.watch = origWatch;
  });
}

function makeBoundedReservations(budgetBytes: number) {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(budgetBytes),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  });
  return new SharedMemoryLedger(platform).openRuntime(platform);
}

function makeReceiptLedger(budgetBytes: number) {
  const receipts: (() => void)[] = [];
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(budgetBytes),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  });
  const ledger = new SharedMemoryLedger(platform, undefined, (receive) => ({
    register(_target: object, id: number) {
      receipts.push(() => receive(id));
    },
    unregister() {
      return true;
    },
  }));
  return {
    ledger,
    reservations: ledger.openRuntime(platform),
    fireReceipts: () => {
      for (const fire of receipts.splice(0)) fire();
    },
  };
}

function makeFakeOwnerFixture(reservations: RuntimeReservations, workerFactory: () => Worker) {
  const host = new ProcessOwnerHost({
    worker: workerFactory,
    allocate: (len) => reservations.buffer("control", { kind: "fixed-buffer", length: bytes(len) }),
    allocateGrowable: (initial, maximum) =>
      reservations.buffer("control", {
        kind: "growable-buffer",
        initial,
        maximum: bytes(maximum),
      }),
    release: (buf) => reservations.release("control", buf),
    attachPipe: () => {
      throw new Error("unused");
    },
    rootLive: () => true,
    launch: () => {},
    fault: () => {},
    report: () => {},
  });
  const transport = createWorkerProcessTransport({ capacity: 4 });
  const registry = new PipePublicationRegistry({
    wake: workerProcessState(transport).wake,
    processCapacity: 4,
    cellsPerProcess: 2,
    maxCells: 8,
  });
  const fakeIdentity = {
    owner: 1,
    laneId: 1,
    pid: 1,
    ownerEpoch: 1,
    sab: new SharedArrayBuffer(LANE_TOTAL_BYTES),
    slotTable: new SharedArrayBuffer(81920),
    ownerStates: new SharedArrayBuffer(4),
    sections: new SharedArrayBuffer(4),
    revocations: [new SharedArrayBuffer(4)],
    allocator: new SharedArrayBuffer(4),
    caller: { uid: 1000, gid: 1000, groups: [], pid: 1, umask: 0o022 },
  };
  transport.data = { pipeRegistry: registry.handle() };
  const rootKey = host.registerRoot(transport, fakeIdentity);
  return { host, transport, fakeIdentity, rootKey };
}

function makeSpawnStopFixture(
  executable: string,
  hooks: {
    readonly isJobStopped: () => boolean;
    readonly parkIfStopped: () => void;
    readonly waitFatal: () => void;
    readonly requestSpawn: () => { poll: () => number | undefined; cancel: () => boolean };
  },
) {
  const transport = createWorkerProcessTransport({ capacity: 8 });
  const state = workerProcessState(transport);
  const park = new Int32Array(new SharedArrayBuffer(4));
  const memory = new WebAssembly.Memory({ initial: 1 });
  const spawnJson = JSON.stringify({
    executable,
    argv: [executable],
    env: {},
    cwd: "/",
    job: -1,
    fds: [],
  });
  new Uint8Array(memory.buffer).set(new TextEncoder().encode(spawnJson), 256);
  const abi = new ProcessABI({
    memory: () => memory,
    descriptors: new DescriptorTable(),
    fs: {} as never,
    pid: transport.pid,
    processIdentity: state.processIdentity,
    signals: state.signals,
    wake: state.wake,
    park,
    isJobStopped: hooks.isJobStopped,
    parkIfStopped: hooks.parkIfStopped,
    waitFatal: hooks.waitFatal,
    service: {
      pid: transport.pid,
      wake: state.wake,
      spawn: () => {
        throw new Error("unused");
      },
      requestSpawn: hooks.requestSpawn,
    } as never,
  });
  return { abi, length: spawnJson.length };
}

describe("S1a: Coalesced KICK_ARMED kicks & producer-stop rescan (backstops disabled)", () => {
  test("ProcessOwner doorbell progresses on coalesced port kick with tick=null and dropped waitAsync", async () => {
    dropSequenceWaits();
    const doorbellSab = new SharedArrayBuffer(OWNER_DOORBELL_BYTES);
    const doorbellView = new Int32Array(doorbellSab);
    const area = allocateOwnerRequestArea();
    const ch = new MessageChannel();
    cleanups.push(() => {
      ch.port1.close();
      ch.port2.close();
    });

    const served: number[] = [];
    const doorbell = new OwnerDoorbell(
      doorbellSab,
      (_key, req) => {
        served.push(req.id);
        new OwnerLaneView(area).complete(req.id, 42);
      },
      null, // backstop disabled
    );
    cleanups.push(() => doorbell.stop());

    doorbell.add(1, new OwnerLaneView(area), ch.port1);
    await waitUntil(
      () => Atomics.load(doorbellView, OWNER_DOORBELL_KICK_ARMED) === 1,
      "kick armed",
    );

    const guestLane = new OwnerRequestLane(area, doorbellSab, ch.port2);
    const id = guestLane.publish(new Uint8Array([1, 2, 3]));

    await waitUntil(() => guestLane.result(id) === 42, "owner reply via coalesced port kick");
    expect(served).toEqual([id]);
    expect(doorbell.stats.backstopFinds).toBe(0);
  });

  test("abrupt kick-producer stop after clearing KICK_ARMED unsticks a second live lane via ProcessOwnerService retire-image", async () => {
    dropSequenceWaits();
    const doorbellSab = new SharedArrayBuffer(OWNER_DOORBELL_BYTES);
    const doorbellView = new Int32Array(doorbellSab);
    const transport = createWorkerProcessTransport({ capacity: 8 });
    const state = workerProcessState(transport);
    const registry = new PipePublicationRegistry({
      wake: state.wake,
      processCapacity: 8,
      cellsPerProcess: 2,
      maxCells: 16,
    });
    const areaA = allocateOwnerRequestArea();
    const areaB = allocateOwnerRequestArea();
    const chA = new MessageChannel();
    const chB = new MessageChannel();
    cleanups.push(() => {
      chA.port1.close();
      chA.port2.close();
      chB.port1.close();
      chB.port2.close();
    });

    const retiredKeys: number[] = [];
    const service = new ProcessOwnerService(
      {
        postMessage(message) {
          if (message.type === "image-settled") retiredKeys.push(message.key);
        },
      },
      undefined,
      undefined,
      undefined,
      null, // backstop tick disabled
    );
    cleanups.push(() => service.stop());

    service.handle({ type: "doorbell", doorbell: doorbellSab });
    service.handle({
      type: "root",
      key: 1,
      directory: transport.directory,
      identity: transport.identity,
      pipeRegistry: registry.handle(),
      vfsAllocator: new SharedArrayBuffer(4),
    });
    const caller = { uid: 1000, gid: 1000, groups: [], pid: 1, umask: 0o022 };
    service.handle({
      type: "image",
      key: 11,
      root: 1,
      directory: transport.directory,
      slot: transport.slot,
      pid: transport.pid,
      generation: transport.generation,
      vfsPid: 1,
      caller,
      lane: areaA.lane,
      body: areaA.body,
      kickPort: chA.port1,
    });
    service.handle({
      type: "image",
      key: 12,
      root: 1,
      directory: transport.directory,
      slot: transport.slot,
      pid: transport.pid,
      generation: transport.generation,
      vfsPid: 1,
      caller,
      lane: areaB.lane,
      body: areaB.body,
      kickPort: chB.port1,
    });

    await waitUntil(
      () => Atomics.load(doorbellView, OWNER_DOORBELL_KICK_ARMED) === 1,
      "kick armed by ProcessOwnerService",
    );

    // Producer A wins CAS(KICK_ARMED: 1 -> 0) and is terminated BEFORE posting its kick.
    expect(Atomics.compareExchange(doorbellView, OWNER_DOORBELL_KICK_ARMED, 1, 0)).toBe(1);
    Atomics.add(doorbellView, OWNER_DOORBELL_SEQ, 1);

    // Producer B publishes a real SIGNAL_DISPOSITION request while KICK_ARMED === 0 and waitAsync is dropped.
    const guestB = new OwnerRequestLane(areaB, doorbellSab, chB.port2);
    const idB = guestB.publish(
      encodeOwnerSignalDisposition(Signal.SIGUSR1, SignalDisposition.IGNORE),
    );

    await Bun.sleep(15);
    expect(guestB.result(idB)).toBeUndefined();

    // Production retire-image message for Producer A must rescan live lanes and serve Producer B.
    service.handle({ type: "retire-image", key: 11 });
    await waitUntil(
      () => guestB.result(idB) === 0,
      "lane B served after production retire-image rescan",
    );
    await waitUntil(() => retiredKeys.includes(11), "image 11 settled");
    expect(retiredKeys).toContain(11);
  });
});

describe("S1a: VFS guest & authority lanes (backstops disabled, dropped waitAsync, Page owner loss)", () => {
  async function createDirectVfsPair() {
    const budget = new TmpfsBudget(16 * 1024 * 1024);
    const engine = new VfsEngine({ tmpfsBudget: budget });
    await engine.mount({
      at: "/",
      driver: new TmpfsDriver({
        volumeId: "s1a-test",
        budget,
        rootMode: 0o755,
        uid: 1000,
        gid: 1000,
      }),
      type: "tmpfs",
    });
    const supervisor = new LaneSupervisor();
    const dispatcher = new VfsKernelDispatcher(engine, supervisor, {
      useWaitAsyncDoorbell: true,
      doorbellRecheckMs: null, // backstop disabled
    });
    // Drop already-armed waitAsync doorbell wakes so ONLY coalesced port kicks can wake the kernel.
    Reflect.set(dispatcher, "armWaitAsyncDoorbell", () => true);
    cleanups.push(() => dispatcher.close());
    return { engine, supervisor, dispatcher };
  }

  test("VFS guest async request, multi-frame >64 KiB read/write, and reply kick progress with backstops=null and dropped waitAsync", async () => {
    const { supervisor, dispatcher } = await createDirectVfsPair();
    const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES);
    const ctrl = new Int32Array(sab);
    Atomics.store(ctrl, WORD_OWNER_EPOCH, supervisor.ownerEpoch);
    const ch = new MessageChannel();
    cleanups.push(() => {
      ch.port1.close();
      ch.port2.close();
    });

    const admitted = supervisor.registerExternalLane(11, sab);
    dispatcher.attachLane(admitted.view, ch.port1, {
      caller: { uid: 1000, gid: 1000, groups: [], pid: 11, umask: 0o022 },
    });

    const client = new VfsGuestClient({
      laneId: 11,
      sab,
      doorbellPort: ch.port2,
      ownerEpoch: supervisor.ownerEpoch,
      caller: { uid: 1000, gid: 1000, groups: [], pid: 11, umask: 0o022 },
      replyRecheckMs: null, // backstop disabled
    });
    cleanups.push(() => client.close());

    // Multi-frame (>64 KiB) writev + readFile proves request, continuation, and reply port kicks.
    const payload = new Uint8Array(150_000);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff;
    const fd = await client.open(encodeBytePath("/big.bin"), {
      access: "readwrite",
      create: true,
      truncate: true,
      mode: 0o644,
    });
    const written = await client.writev(fd, [payload]);
    expect(written).toBe(payload.byteLength);
    await client.closeFd(fd);

    const readBack = await client.readFile(encodeBytePath("/big.bin"));
    expect(readBack.bytes.byteLength).toBe(payload.byteLength);
    expect(readBack.bytes[0]).toBe(payload[0]);
    expect(readBack.bytes[payload.length - 1]).toBe(payload[payload.length - 1]);
    expect(Atomics.load(ctrl, WORD_KICK_ARMED)).toBe(1);
  });

  test("Authority lane (LaneKernel) progresses with tick=null and dropped waitAsync via coalesced port kick", async () => {
    dropSequenceWaits();
    const { supervisor, dispatcher } = await createDirectVfsPair();
    const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES);
    const ctrl = new Int32Array(sab);
    Atomics.store(ctrl, WORD_OWNER_EPOCH, supervisor.ownerEpoch);
    const ch = new MessageChannel();
    cleanups.push(() => {
      ch.port1.close();
      ch.port2.close();
    });

    const served: number[] = [];
    const admitted = supervisor.registerExternalLane(12, sab);
    dispatcher.attachAuthorityLane(
      admitted.view,
      async (req) => {
        if (req.type === "exitProcess") served.push(req.pid);
        return [];
      },
      ch.port1,
    );

    const kernel = new LaneKernel(sab, supervisor.ownerEpoch, undefined, null, ch.port2);
    cleanups.push(() => kernel.stopped());
    await kernel.exitProcess(77);
    expect(served).toEqual([77]);
  });

  test("Page-side VFS owner loss routes through SharedFilesystem -> subscribeVfsRuntimeHooks to wake directory.wake, parked async guest, and authority LaneKernel", async () => {
    dropSequenceWaits();
    const fs = new SharedFilesystem({ storage: "memory" });
    cleanups.push(() => fs.dispose().catch(ignoreError));
    await fs.ready();

    const transport = createWorkerProcessTransport({ capacity: 4 });
    const rootWake = workerProcessState(transport).wake;
    const wakeBefore = Atomics.load(rootWake, 0);

    const identity = fs.createIdentity();
    const conn = fs.connect(identity);
    cleanups.push(() => conn.port.close());
    const guest = new VfsGuestClient({
      laneId: conn.laneId,
      sab: conn.sab,
      doorbellPort: conn.port,
      ownerEpoch: conn.ownerEpoch,
      caller: conn.caller,
      attachGeneration: conn.attachGeneration,
      replyRecheckMs: null,
    });
    cleanups.push(() => guest.close());
    // Ensure attach settled before parking on a silent lane.
    await guest.stat(encodeBytePath("/"));

    const authLane = fs.openSpawnLane(() => {});
    cleanups.push(() => authLane.port.close());
    const auth = new LaneKernel(authLane.sab, authLane.ownerEpoch, undefined, null, authLane.port);
    cleanups.push(() => auth.stopped());

    const stopHooks = subscribeVfsRuntimeHooks(
      fs,
      () => transport,
      () => [transport],
      () => {
        guest.notifyOwnerLost();
        auth.notifyOwnerLost();
      },
    );
    cleanups.push(stopHooks);

    // Silence kernel responses by clearing WORD_KICK_ARMED and intercepting failOwner after requests park.
    const ctrlGuest = new Int32Array(conn.sab);
    const ctrlAuth = new Int32Array(authLane.sab);
    // Park both clients against a non-responsive kernel by terminating the kernel worker silently.
    const worker = Reflect.get(fs, "kernelWorker") as Worker;
    worker.terminate();
    const pendingGuest = guest.stat(encodeBytePath("/after-crash"));
    const pendingAuth = auth.spawnFds(1, 2, [0]);
    await waitUntil(
      () =>
        Atomics.load(ctrlGuest, WORD_REPLY_KICK_ARMED) === 1 &&
        Atomics.load(ctrlAuth, WORD_REPLY_KICK_ARMED) === 1,
      "both guest and authority clients parked",
    );

    const failOwner = Reflect.get(fs, "failOwner") as (error: Error) => void;
    failOwner.call(fs, new VfsOwnerLostError("injected kernel crash"));

    await expect(pendingGuest).rejects.toBeInstanceOf(VfsOwnerLostError);
    await expect(pendingAuth).rejects.toBeInstanceOf(KernelLaneLost);
    expect(Atomics.load(rootWake, 0)).toBeGreaterThan(wakeBefore);
  });

  test("primary VFS attach refusal wakes parked threadPark before releasing park registration", async () => {
    const fs = new SharedFilesystem({ storage: "memory" });
    cleanups.push(() => fs.dispose());
    await fs.ready();

    const reservations = makeBoundedReservations(1024);
    const hold = new ThreadParkHold(reservations, 42, false);
    const parkBefore = Atomics.load(hold.view, 0);

    const host = Reflect.get(fs, "host") as {
      attachGuestLane: (...args: unknown[]) => Promise<void>;
    };
    const origAttach = host.attachGuestLane.bind(host);
    host.attachGuestLane = () => Promise.reject(new Error("attach refused"));
    cleanups.push(() => {
      host.attachGuestLane = origAttach;
    });

    const identity = fs.createIdentity();
    const conn = fs.connect(identity, null, undefined, hold.vfsHold());
    cleanups.push(() => conn.port.close());

    await waitUntil(() => hold.isReleased, "park hold released after attach refusal");
    expect(Atomics.load(hold.view, 0)).toBeGreaterThan(parkBefore);
    expect(Atomics.load(new Int32Array(identity.sab), WORD_OWNER_EPOCH)).toBe(0);
  });

  test("cancelled async attach settles sequence waiter before releasing lane and never disarms a newer reply waiter", async () => {
    const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES);
    const ctrl = new Int32Array(sab);
    Atomics.store(ctrl, WORD_OWNER_EPOCH, 1);
    Atomics.store(ctrl, WORD_TARGET_GENERATION, 1);
    Atomics.store(ctrl, WORD_ATTACH_GENERATION, 0);
    const ch = new MessageChannel();
    cleanups.push(() => {
      ch.port1.close();
      ch.port2.close();
    });

    const client = new VfsGuestClient({
      laneId: 22,
      sab,
      doorbellPort: ch.port2,
      ownerEpoch: 1,
      caller: { uid: 1000, gid: 1000, groups: [], pid: 22, umask: 0o022 },
      attachGeneration: 1,
      replyRecheckMs: null,
    });
    cleanups.push(() => client.close());

    // Call 1 parks awaiting attach generation 1.
    const first = client.stat(encodeBytePath("/a"));
    await waitUntil(
      () => Atomics.load(ctrl, WORD_REPLY_KICK_ARMED) === 1,
      "first attach wait armed",
    );

    // Cancel call 1 -> attach waiter settles and clears WORD_REPLY_KICK_ARMED before lane release.
    client.requestCancel();
    await expect(first).rejects.toMatchObject({ errno: Errno.EINTR });
    expect(Atomics.load(ctrl, WORD_REPLY_KICK_ARMED)).toBe(0);

    // Attach succeeds; start call 2 which arms a fresh reply waiter with backstops disabled.
    Atomics.store(ctrl, WORD_ATTACH_GENERATION, 1);
    const second = client.getcwd();
    await waitUntil(
      () => Atomics.load(ctrl, WORD_REPLY_KICK_ARMED) === 1,
      "second reply wait armed",
    );

    // Stale notification on WORD_WAIT_SEQ (without advancing seq) must NOT disarm call 2.
    Atomics.notify(ctrl, WORD_WAIT_SEQ);
    await Bun.sleep(10);
    expect(Atomics.load(ctrl, WORD_REPLY_KICK_ARMED)).toBe(1);

    // Deliver call 2 reply solely via coalesced reply kick (replyRecheckMs === null).
    const inc = Atomics.load(ctrl, WORD_REQUEST_INCARNATION);
    const payload = new Uint8Array(sab, 4096, 1);
    payload[0] = 47; // "/"
    Atomics.store(ctrl, WORD_REPLY_INCARNATION, inc);
    Atomics.store(ctrl, WORD_ERRNO, 0);
    Atomics.store(ctrl, WORD_RES_LO, 1);
    Atomics.store(ctrl, WORD_RES_HI, 0);
    Atomics.store(ctrl, WORD_FRAME_LEN, 1);
    Atomics.store(ctrl, WORD_STATE, LaneState.DONE);
    Atomics.add(ctrl, WORD_WAIT_SEQ, 1);
    expect(Atomics.compareExchange(ctrl, WORD_REPLY_KICK_ARMED, 1, 0)).toBe(1);
    ch.port1.postMessage(0);

    const cwd = await second;
    expect(new TextDecoder().decode(cwd)).toBe("/");
  });

  test("mixed VFS-watch runtime_proc.poll arms WORD_WATCH_KICK_ARMED and wakes directory.wake via subscribeVfsRuntimeHooks", async () => {
    const harness = await createNetHarness();
    cleanups.push(() => harness.dispose());
    await harness.fs.mkdirp("/watched");

    const transport = createWorkerProcessTransport({ capacity: 4 });
    const stopHooks = subscribeVfsRuntimeHooks(
      harness.fs,
      () => transport,
      () => [transport],
      () => {},
    );
    cleanups.push(stopHooks);

    const parkSab = new SharedArrayBuffer(4);
    const worker = await harness.spawnWorker({ parkSab });
    const readySab = new SharedArrayBuffer(4);
    const readyCell = new Int32Array(readySab);
    const dirWake = workerProcessState(transport).wake;
    const pollCall = worker.call<{
      count: number;
      userdata: number;
      armedDuringWait: boolean;
      waitResult: string;
      watchSeqAfter: number;
      watchSeqBefore: number;
      kickArmedAfter: number;
    }>({
      op: "mixedWatchPoll",
      dirPath: "/watched",
      directoryWake: dirWake.buffer as SharedArrayBuffer,
      directoryWakeByteOffset: dirWake.byteOffset,
      laneSab: worker.identity.sab,
      readySab,
      timeoutMs: 5_000,
    });

    await waitUntil(() => Atomics.load(readyCell, 0) === 1, "mixed watch poll entered wait");
    await harness.fs.writeFile("/watched/a.txt", new Uint8Array([65]));

    const res = await pollCall;
    expect(res.count).toBe(1);
    expect(res.userdata).toBe(111);
    expect(res.armedDuringWait).toBe(true);
    expect(res.waitResult).toBe("ok");
    expect(res.watchSeqAfter).toBeGreaterThan(res.watchSeqBefore);
    expect(res.kickArmedAfter).toBe(0);
  });
});

describe("S1a: Idle socket polls park cleanly on threadPark and socket detach wakes externalPollWake", () => {
  test("idle socket parks without spinning on BOTH Wasi.poll_oneoff and runtime_proc.poll, then wakes on peer data", async () => {
    const harness = await createNetHarness();
    cleanups.push(() => harness.dispose());

    const parkSab = new SharedArrayBuffer(4);
    const waitStatsSab = new SharedArrayBuffer(16);
    const waitStats = new Int32Array(waitStatsSab);
    const workerA = await harness.spawnWorker({ parkSab, waitStats: waitStatsSab });
    const workerB = await harness.spawnWorker();

    // Establish a real loopback TCP connection between workerA (server) and workerB (peer).
    const listenSock = await workerA.call<{ errno: number; fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_INET4,
      type: NET_TYPE_STREAM,
      protocol: NET_PROTO_TCP,
    });
    expect(listenSock.errno).toBe(0);
    const bindAddr = encodeWireSockAddr({ domain: 1, address: "127.0.0.1", port: 0 })!;
    expect(
      (await workerA.call<{ errno: number }>({ op: "bind", fd: listenSock.fd, addr: bindAddr }))
        .errno,
    ).toBe(0);
    expect(
      (await workerA.call<{ errno: number }>({ op: "listen", fd: listenSock.fd, backlog: 4 }))
        .errno,
    ).toBe(0);
    const bound = await workerA.call<{ errno: number; addr: Uint8Array }>({
      op: "getsockname",
      fd: listenSock.fd,
      bufLen: 64,
    });
    expect(bound.errno).toBe(0);

    const peerSock = await workerB.call<{ errno: number; fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_INET4,
      type: NET_TYPE_STREAM,
      protocol: NET_PROTO_TCP,
    });
    expect(peerSock.errno).toBe(0);
    expect(
      (await workerB.call<{ errno: number }>({ op: "connect", fd: peerSock.fd, addr: bound.addr }))
        .errno,
    ).toBe(0);
    const accepted = await workerA.call<{ errno: number; fd: number }>({
      op: "accept4",
      fd: listenSock.fd,
      flags: 0,
    });
    expect(accepted.errno).toBe(0);
    const fd0 = accepted.fd;
    const fd1 = peerSock.fd;

    // 1. Wasi.poll_oneoff on idle fd0 must block once (not-equal === 0) and wake on peer write.
    const pollOneoffCall = workerA.call<{
      errno: number;
      nevents: number;
      events: { userdata: number; type: number }[];
    }>({
      op: "wasiPollOneoff",
      fd: fd0,
      eventType: 1,
      timeoutNs: "10000000000",
    });
    await waitUntil(() => Atomics.load(waitStats, 0) >= 1, "poll_oneoff entered wait");
    await Bun.sleep(25);
    expect(Atomics.load(waitStats, 0)).toBe(1);
    expect(Atomics.load(waitStats, 2)).toBe(0);

    const sent1 = await workerB.call<{ errno: number; count: number }>({
      op: "send",
      fd: fd1,
      data: new Uint8Array([104, 105]),
      flags: 0,
    });
    expect(sent1.errno).toBe(0);
    const res1 = await pollOneoffCall;
    expect(res1.errno).toBe(0);
    expect(res1.nevents).toBe(1);
    expect(Atomics.load(waitStats, 1)).toBe(1);
    expect(Atomics.load(waitStats, 2)).toBe(0);

    // Drain bytes so fd0 is idle again.
    await workerA.call({ op: "recv", fd: fd0, len: 8, flags: 0 });
    Atomics.store(waitStats, 0, 0);
    Atomics.store(waitStats, 1, 0);
    Atomics.store(waitStats, 2, 0);
    Atomics.store(waitStats, 3, 0);

    // 2. runtime_proc.poll on idle fd0 must block once (not-equal === 0) and wake on peer write.
    const procPollCall = workerA.call<{ count: number; userdata: number }>({
      op: "procPoll",
      kind: PollKind.FD_READ,
      fd: fd0,
      timeoutMs: 10_000,
    });
    await waitUntil(() => Atomics.load(waitStats, 0) >= 1, "runtime_proc.poll entered wait");
    await Bun.sleep(25);
    expect(Atomics.load(waitStats, 0)).toBe(1);
    expect(Atomics.load(waitStats, 2)).toBe(0);

    const sent2 = await workerB.call<{ errno: number; count: number }>({
      op: "send",
      fd: fd1,
      data: new Uint8Array([121, 111]),
      flags: 0,
    });
    expect(sent2.errno).toBe(0);
    const res2 = await procPollCall;
    expect(res2.count).toBe(1);
    expect(res2.userdata).toBe(99);
    expect(Atomics.load(waitStats, 1)).toBe(1);
    expect(Atomics.load(waitStats, 2)).toBe(0);
  });

  test("socket detach publishes NET_WORD_CLOSED and wakes externalPollWake before clearing it", async () => {
    const harness = await createNetHarness();
    cleanups.push(() => harness.dispose());

    const identity = harness.fs.createIdentity();
    const fsConn = harness.fs.connect(identity);
    cleanups.push(() => fsConn.port.close());
    const vfsClient = new VfsRuntimeClient(fsConn);
    cleanups.push(() => vfsClient.dispose());
    // Wait until the kernel has attached the identity's process context.
    vfsClient.preopen("/");
    const laneSab = new SharedArrayBuffer(69_632);
    const parkSab = new SharedArrayBuffer(4);
    const extWakeSab = new SharedArrayBuffer(4);
    const park = new Int32Array(parkSab);
    const extWake = new Int32Array(extWakeSab);
    const ch = new MessageChannel();
    cleanups.push(() => {
      ch.port1.close();
      ch.port2.close();
    });

    const attached = await harness.router.attachWorker({
      vfsPid: identity.pid,
      slotTable: identity.slotTable!,
      lane: laneSab,
      park: parkSab,
      port: ch.port1,
    });
    ch.port2.postMessage({ type: "poll-wake", wake: extWakeSab, byteOffset: 0 });
    await Bun.sleep(10);

    const parkBefore = Atomics.load(park, 0);
    const extBefore = Atomics.load(extWake, 0);
    await attached.detach();
    expect(
      Atomics.load(new Int32Array(laneSab, 0, NET_LANE_HEADER_BYTES / 4), NET_WORD_CLOSED),
    ).not.toBe(0);
    expect(Atomics.load(park, 0)).toBeGreaterThan(parkBefore);
    expect(Atomics.load(extWake, 0)).toBeGreaterThan(extBefore);
  });
});

describe("S1a: Wasi.poll_oneoff unified wake registration & 10 ms clamp restricted to unregistered adapters", () => {
  function runPollOneoff(stream: Stream, timeoutNs: bigint) {
    const memory = new WebAssembly.Memory({ initial: 4 });
    const park = new Int32Array(new SharedArrayBuffer(4));
    const wasi = new Wasi({
      args: ["poll-test"],
      env: {},
      fs: {} as never,
      preopens: {},
      namespaces: { env: { memory } },
      park,
      stdout() {},
      stderr() {},
      sleep() {},
    });
    const fd = wasi.descriptors.open(stream, RIGHTS_ALL, RIGHTS_ALL);
    const view = new DataView(memory.buffer);
    // Subscription 0: FD_READ (tag=1) at offset 0 (48 bytes)
    view.setBigUint64(0, 101n, true);
    view.setUint8(8, 1);
    view.setUint32(16, fd, true);
    // Subscription 1: CLOCK (tag=0) at offset 48 (48 bytes)
    view.setBigUint64(48, 202n, true);
    view.setUint8(56, 0);
    view.setUint32(64, 1, true); // CLOCK_MONOTONIC
    view.setBigUint64(72, timeoutNs, true);
    view.setBigUint64(80, 0n, true);
    view.setUint16(88, 0, true); // relative

    const mod = guestModule("wasi_snapshot_preview1", [
      { name: "poll_oneoff", parameters: ["i32", "i32", "i32", "i32"] },
    ]);
    const instance = new WebAssembly.Instance(mod, wasi.imports(mod));
    wasi.bindMemory(memory);
    const pollOneoff = instance.exports.poll_oneoff as (
      inPtr: number,
      outPtr: number,
      nsub: number,
      neventsPtr: number,
    ) => number;
    const errno = pollOneoff(0, 256, 2, 512);
    const outView = new DataView(memory.buffer);
    const nevents = outView.getUint32(512, true);
    const firstUserdata = nevents > 0 ? outView.getBigUint64(256, true) : 0n;
    return { errno, nevents, firstUserdata };
  }

  test("registered Stream.registerWake parks once for full deadline without 10 ms polling and releases registration", () => {
    let registered = 0;
    let released = 0;
    let readinessChecks = 0;
    const stream: Stream = {
      kind: "pipe",
      read: () => 0,
      write: () => 0,
      readiness: () => {
        readinessChecks++;
        return { readable: false, writable: false, hangup: false };
      },
      registerWake: () => {
        registered++;
        return () => {
          released++;
        };
      },
    };
    const result = runPollOneoff(stream, 45_000_000n);
    expect(result.errno).toBe(0);
    expect(result.nevents).toBe(1);
    expect(result.firstUserdata).toBe(202n);
    expect(registered).toBe(1);
    expect(released).toBe(1);
    // One initial scan + one post-wait scan (no 10 ms rescan loop).
    expect(readinessChecks).toBe(2);
  });

  test("unregistered adapter (no registerWake) retains <=10 ms bounded rescan wait", () => {
    let readinessChecks = 0;
    const stream: Stream = {
      kind: "pipe",
      read: () => 0,
      write: () => 0,
      readiness: () => ({ readable: ++readinessChecks >= 4, writable: false, hangup: false }),
    };
    const result = runPollOneoff(stream, 60_000_000n);
    expect(result.errno).toBe(0);
    expect(result.nevents).toBe(1);
    expect(result.firstUserdata).toBe(101n);
    expect(readinessChecks).toBe(4);
  });
});

describe("S1a: I10 both-sides-of-commit semantics on current ABI", () => {
  test("KernelSocketTable write-once ConnectAttemptOutcome arbitrates cancel-before-commit, commit-before-cancel, and error-before-cancel", async () => {
    const ns = await NetNamespace.create();
    const table = new KernelSocketTable(ns);
    const makeConnector = () => {
      const deferred = Promise.withResolvers<NetOutboundStream>();
      return { deferred, connect: () => deferred.promise };
    };
    const fakeStream = (port: number): NetOutboundStream => ({
      readable: new ReadableStream<Uint8Array>({ start() {} }),
      writable: new WritableStream<Uint8Array>({ write() {} }),
      remote: { family: "IPv4", address: "93.184.216.34", port },
    });

    const requireSocket = (): KernelSocketEndpoint => {
      const ep = table.createSocket(NetDomain.INET4, NetType.STREAM, NetProtocol.DEFAULT);
      if (!(ep instanceof KernelSocketEndpoint)) throw new Error("failed to create socket");
      return ep;
    };

    // Case 1: cancel BEFORE commit wins; late open cannot flip outcome.
    const conn1 = makeConnector();
    const c1 = requireSocket();
    const r1 = table.connectTcp(
      c1,
      { domain: NetDomain.INET4, address: "93.184.216.34", port: 80 },
      conn1.connect,
    );
    expect(r1.kind).toBe("pending");
    if (r1.kind !== "pending") return;
    c1.abortPendingConnect();
    expect(r1.attempt.outcome.kind).toBe("cancelled");
    conn1.deferred.resolve(fakeStream(80));
    await Bun.sleep(5);
    expect(r1.attempt.outcome.kind).toBe("cancelled");

    // Case 2: commit BEFORE cancel wins; late abortPendingConnect preserves connected.
    const conn2 = makeConnector();
    const c2 = requireSocket();
    const r2 = table.connectTcp(
      c2,
      { domain: NetDomain.INET4, address: "93.184.216.34", port: 80 },
      conn2.connect,
    );
    expect(r2.kind).toBe("pending");
    if (r2.kind !== "pending") return;
    conn2.deferred.resolve(fakeStream(80));
    await waitUntil(() => r2.attempt.outcome.kind === "connected", "outbound connected");
    c2.abortPendingConnect();
    expect(r2.attempt.outcome.kind).toBe("connected");

    // Case 3: error BEFORE cancel preserves failed outcome.
    const conn3 = makeConnector();
    const c3 = requireSocket();
    const r3 = table.connectTcp(
      c3,
      { domain: NetDomain.INET4, address: "93.184.216.34", port: 80 },
      conn3.connect,
    );
    expect(r3.kind).toBe("pending");
    if (r3.kind !== "pending") return;
    conn3.deferred.reject(new NetConnectError("ECONNREFUSED", "refused"));
    await waitUntil(() => r3.attempt.outcome.kind === "failed", "outbound failed");
    c3.abortPendingConnect();
    expect(r3.attempt.outcome.kind).toBe("failed");
  });

  test("ProcessABI.ownerSpawn cancels only when unclaimed and finishes committed child pid when claimed under SIGSTOP", () => {
    const events: string[] = [];
    let attempt = 0;
    let stopped = false;
    let pollCalls = 0;
    const { abi, length } = makeSpawnStopFixture("/bin/true", {
      isJobStopped: () => stopped,
      parkIfStopped: () => {
        if (!stopped) return;
        events.push("park");
        stopped = false;
      },
      waitFatal: () => {
        events.push("waitFatal");
        if (attempt === 1) stopped = true;
      },
      requestSpawn: () => {
        attempt++;
        events.push(`request:${attempt}`);
        if (attempt === 1) {
          return {
            poll: () => undefined,
            cancel: () => {
              events.push("cancel:unclaimed");
              return true;
            },
          };
        }
        stopped = true;
        return {
          poll: () => {
            pollCalls++;
            return pollCalls >= 3 ? 99 : undefined;
          },
          cancel: () => {
            events.push("cancel:claimed-refused");
            return false;
          },
        };
      },
    });

    const childPid = abi.imports.spawn!(256, length);
    expect(childPid).toBe(99);
    expect(events).toEqual([
      "request:1",
      "waitFatal",
      "cancel:unclaimed",
      "park",
      "request:2",
      "cancel:claimed-refused",
      "waitFatal",
      "park",
    ]);
  });

  test("ProcessABI.ownerSpawn parks on SIGSTOP and preserves original errno without republishing when a claimed spawn commits a failure", () => {
    const events: string[] = [];
    let publications = 0;
    let pollCalls = 0;
    let stopped = false;
    const { abi, length } = makeSpawnStopFixture("/bin/missing", {
      isJobStopped: () => stopped,
      parkIfStopped: () => {
        if (!stopped) return;
        events.push("park");
        stopped = false;
      },
      waitFatal: () => {
        events.push("waitFatal");
      },
      requestSpawn: () => {
        publications++;
        events.push(`publish:${publications}`);
        stopped = true;
        return {
          poll: () => {
            pollCalls++;
            if (pollCalls >= 2) throw new ProcessError(ProcessErrno.NOMEM, "spawn refused");
            return undefined;
          },
          cancel: () => {
            events.push("cancel:claimed-refused");
            return false;
          },
        };
      },
    });

    const rc = abi.imports.spawn!(256, length);
    expect(rc).toBe(-ProcessErrno.NOMEM);
    expect(publications).toBe(1);
    expect(events).toEqual(["publish:1", "cancel:claimed-refused", "park"]);
  });

  test("wait_job(CLEANUP) preserves pending caught signal without EINTR while parking on SIGSTOP/SIGCONT", () => {
    const registry = new ExecutableRegistry();
    const supervisor = new ProcessSupervisor({
      registry,
      launch: () => {
        throw new Error("unused");
      },
    });
    const root = supervisor.createRoot();
    const childJob = supervisor.jobOf(root) + 1;
    const transport = createWorkerProcessTransport({ capacity: 4 });
    const signals = workerProcessState(transport).signals;
    setSignalDisposition(signals.signalState, Signal.SIGTERM, SignalDisposition.HANDLE);
    controlStore(signals.signalState, Signal.SIGTERM - 1, SIGNAL_PENDING);

    let cleanupReady = false;
    let stopped = true;
    const events: string[] = [];
    const memory = new WebAssembly.Memory({ initial: 1 });

    supervisor.registerJobCleanupWake = () => () => {};
    supervisor.registerRevocation = () => () => {};
    supervisor.jobCleanupReady = () => cleanupReady;
    supervisor.waitJob = () => ({ kind: "exited", code: 0, status: 0 });

    const abi = new ProcessABI({
      memory: () => memory,
      descriptors: new DescriptorTable(),
      fs: {} as never,
      pid: root,
      processIdentity: { pid: root, parentPid: 0 },
      service: supervisor,
      signals,
      wake: new Int32Array(new SharedArrayBuffer(4)),
      parkIfStopped: () => {
        if (!stopped) return;
        events.push("park-stop");
        stopped = false;
        cleanupReady = true;
      },
      wait: () => {
        events.push("wait");
      },
    });

    expect(abi.imports.wait_job!(childJob, 2, 128)).toBe(0);
    expect(events).toEqual(["park-stop"]);
    expect((controlLoad(signals.signalState, Signal.SIGTERM - 1) & SIGNAL_PENDING) !== 0).toBe(
      true,
    );
  });

  test("VfsGuestClient waitCancellableSync commits DONE cleanly on post-commit SIGSTOP race and leaves lane IDLE before parking", () => {
    const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES);
    const ctrl = new Int32Array(sab);
    const parkSab = new SharedArrayBuffer(4);
    const park = new Int32Array(parkSab);
    Atomics.store(ctrl, WORD_OWNER_EPOCH, 1);
    const ch = new MessageChannel();
    cleanups.push(() => {
      ch.port1.close();
      ch.port2.close();
    });

    const client = new VfsGuestClient({
      laneId: 33,
      sab,
      doorbellPort: ch.port2,
      ownerEpoch: 1,
      caller: { uid: 1000, gid: 1000, groups: [], pid: 33, umask: 0o022 },
      park,
    });
    cleanups.push(() => client.close());

    let parkedAfterCommit = false;
    let laneStateAtPark = -1;
    let committed = false;

    client.flockSync(3, "exclusive", true, {
      isJobStopped: () => {
        if (!committed) {
          committed = true;
          const inc = Atomics.load(ctrl, WORD_REQUEST_INCARNATION);
          Atomics.store(ctrl, WORD_REPLY_INCARNATION, inc);
          Atomics.store(ctrl, WORD_ERRNO, 0);
          Atomics.store(ctrl, WORD_RES_LO, 0);
          Atomics.store(ctrl, WORD_RES_HI, 0);
          Atomics.store(ctrl, WORD_FRAME_LEN, 0);
          Atomics.store(ctrl, WORD_STATE, LaneState.DONE);
          Atomics.add(park, 0, 1);
        }
        return true;
      },
      parkIfJobStopped: () => {
        parkedAfterCommit = true;
        laneStateAtPark = Atomics.load(ctrl, WORD_STATE);
      },
    });
    expect(parkedAfterCommit).toBe(true);
    expect(laneStateAtPark).toBe(LaneState.IDLE);
  });

  test("I10 matrix: pipe partial read/write, accept4, tty_ioctl, and wait_pid preserve committed results vs clean EINTR", async () => {
    // 1. Pipe read/write partial count preserved while zero-byte wait yields -EAGAIN / EINTR.
    const pipe = new PipeController({ capacity: 16 });
    const reader = attachPipeEndpoint(pipe.retain(1, "read").handle());
    const writer = attachPipeEndpoint(pipe.retain(1, "write").handle());
    expect(writer.tryWrite([new Uint8Array([1, 2, 3, 4])])).toBe(4);
    const readBuf = new Uint8Array(8);
    expect(reader.tryRead([readBuf])).toBe(4);
    expect(reader.tryRead([readBuf])).toBe(-ProcessErrno.AGAIN);

    // 2. Socket accept4: pending peer queued -> accepted cleanly; empty listener -> EAGAIN.
    const ns = await NetNamespace.create();
    const table = new KernelSocketTable(ns);
    const listener = table.createSocket(NetDomain.INET4, NetType.STREAM, NetProtocol.DEFAULT);
    if (!(listener instanceof KernelSocketEndpoint)) throw new Error("expected socket");
    expect(
      table.bindTcp(listener, { domain: NetDomain.INET4, address: "127.0.0.1", port: 0 }),
    ).toBe(0);
    expect(table.listen(listener, 4)).toBe(0);
    expect(listener.claimNextAccept(1)).toBeUndefined();
    const clientSock = table.createSocket(NetDomain.INET4, NetType.STREAM, NetProtocol.DEFAULT);
    if (!(clientSock instanceof KernelSocketEndpoint)) throw new Error("expected socket");
    const bound = listener.localAddr!;
    const connRes = table.connectTcp(clientSock, bound);
    expect(connRes.kind).toBe("connected");
    // Cancel/rollback before fd install returns the exact same peer to the front of the queue.
    const claimed1 = listener.claimNextAccept(10);
    expect(claimed1).toBeInstanceOf(KernelSocketEndpoint);
    expect(listener.releaseClaimedAccept(10)).toBe(true);
    const claimed2 = listener.claimNextAccept(11);
    expect(claimed2).toBe(claimed1);
    expect(listener.commitClaimedAccept(11)).toBe(true);
    expect(listener.claimNextAccept(12)).toBeUndefined();
    table.dispose();
    ns.dispose();

    // 3. TTY ioctl: non-blocking foreground tcgetattr commits synchronously without losing state.
    const ttyTable = allocateTtyTable();
    const ttyCtrl = new TtyController(ttyTable);
    const ttyCaller = {
      imageKey: 1,
      pid: 1,
      logicalPid: 1,
      pgid: 1,
      sid: 1,
      uid: 1000,
      gid: 1000,
    };
    const masterDesc = ttyCtrl.openPtmx(ttyCaller, 0);
    expect(masterDesc.endpointId).toBeGreaterThan(0);
    const tcget = ttyCtrl.ioctl(ttyCaller, masterDesc.endpointId, 0x5401, 0, new Uint8Array(0));
    expect(tcget.kind).toBe("done");
    if (tcget.kind === "done") expect(tcget.result).toBe(0);

    // 4. wait_pid: committed child exit collected intact; empty wait with pending signal returns EINTR.
    const supervisor = new ProcessSupervisor({
      registry: new ExecutableRegistry(),
      launch: () => {
        throw new Error("unused");
      },
    });
    cleanups.push(() => supervisor.dispose());
    const root = supervisor.createRoot();
    const record = supervisor.get(root)!;
    setSignalDisposition(record.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE);
    controlStore(record.signalState, Signal.SIGUSR1 - 1, SIGNAL_PENDING);
    const mem = new WebAssembly.Memory({ initial: 1 });
    const abi = new ProcessABI({
      memory: () => mem,
      descriptors: record.image.descriptors,
      fs: {} as never,
      pid: root,
      processIdentity: record.processIdentity,
      service: supervisor,
      signals: record,
      wake: new Int32Array(new SharedArrayBuffer(4)),
    });
    // waitid: unknown child -> ECHILD; live child (WNOHANG) -> 0 with si_pid=0; exited child -> 0 + siginfo copied out.
    expect(abi.imports.waitid!(1, 999, 5, 64)).toBe(-ProcessErrno.CHILD);
    supervisor.waitid = () => ({ pid: 0, code: 0, status: 0, uid: 0, signo: 0 });
    expect(abi.imports.waitid!(1, 999, 5, 64)).toBe(0);
    const emptyOut = new DataView(mem.buffer, 64, 20);
    expect(emptyOut.getInt32(0, true)).toBe(0);
    supervisor.waitid = () => ({ pid: 999, code: 1, status: 7, uid: 0, signo: 17 });
    expect(abi.imports.waitid!(1, 999, 5, 64)).toBe(0);
    const waitOut = new DataView(mem.buffer, 64, 20);
    expect(waitOut.getInt32(0, true)).toBe(999);
    expect(waitOut.getInt32(4, true)).toBe(1);
    expect(waitOut.getInt32(8, true)).toBe(7);
    expect(waitOut.getInt32(16, true)).toBe(17);
  });
});

describe("S1a: I13 ThreadParkHold reservation simulator", () => {
  test("budget refusal before Worker construction throws ENOMEM with zero leaked bytes", () => {
    const reservations = makeBoundedReservations(16);
    const filler = reservations.buffer("control", { kind: "fixed-buffer", length: bytes(14) });
    const manager = new ThreadParkManager(reservations, () => true);
    const before = reservations.snapshot().reservedBytes;

    expect(() => manager.allocate(10)).toThrow(SharedMemoryAdmissionError);
    expect(reservations.snapshot().reservedBytes).toBe(before);
    expect(filler.byteLength).toBe(14);
  });

  test("managed private 3-way holds refund the exact park lane only after vfs, owner, and proven guest all settle", () => {
    const reservations = makeBoundedReservations(1024);
    const manager = new ThreadParkManager(reservations, () => true);
    const baseline = reservations.snapshot().reservedBytes;

    const hold = manager.allocate(20);
    expect(reservations.snapshot().reservedBytes).toBe(baseline + PARK_LANE_BYTES);
    const vfs = hold.vfsHold();
    hold.retain("owner");
    hold.retain("guest");

    hold.settle("owner");
    expect(reservations.snapshot().reservedBytes).toBe(baseline + PARK_LANE_BYTES);
    hold.settleGuest(true);
    expect(reservations.snapshot().reservedBytes).toBe(baseline + PARK_LANE_BYTES);
    vfs.release();
    expect(hold.isReleased).toBe(true);
    expect(reservations.snapshot().reservedBytes).toBe(baseline);
  });

  test("partial attach rollback and exec overlap isolate incarnations cleanly", () => {
    const reservations = makeBoundedReservations(1024);
    const manager = new ThreadParkManager(reservations, () => true);
    const baseline = reservations.snapshot().reservedBytes;

    const staged = manager.allocate(30);
    const stagedVfs = staged.vfsHold();
    manager.stageForLane(100, staged);
    manager.forgetStagedLane(100);
    stagedVfs.release();
    expect(staged.isReleased).toBe(true);
    expect(reservations.snapshot().reservedBytes).toBe(baseline);

    const outgoing = manager.allocate(31);
    const incoming = manager.allocate(31);
    outgoing.retain("guest");
    incoming.retain("guest");
    expect(reservations.snapshot().reservedBytes).toBe(baseline + 2 * PARK_LANE_BYTES);

    outgoing.settleGuest(true);
    expect(outgoing.isReleased).toBe(true);
    expect(incoming.isReleased).toBe(false);
    expect(reservations.snapshot().reservedBytes).toBe(baseline + PARK_LANE_BYTES);

    incoming.settleGuest(true);
    expect(incoming.isReleased).toBe(true);
    expect(reservations.snapshot().reservedBytes).toBe(baseline);
  });

  test("failed stop (unmapped=false) permanently retains the park lane as debt", () => {
    const reservations = makeBoundedReservations(1024);
    const manager = new ThreadParkManager(reservations, () => true);

    const hold = manager.allocate(40);
    const vfs = hold.vfsHold();
    hold.retain("owner");
    hold.retain("guest");

    hold.settleGuest(false);
    vfs.release();
    hold.settle("owner");
    expect(hold.isReleased).toBe(false);
    expect(reservations.snapshot().debtBytes).toBe(PARK_LANE_BYTES);
    expect(reservations.snapshot().reservedBytes).toBe(PARK_LANE_BYTES);
  });

  test("embedder exposure at creation and late runtime.processes()/transportFor handout never prematurely release live holds and wait for finalization", () => {
    const reservations = makeBoundedReservations(1024);
    const embedderManager = new ThreadParkManager(reservations, () => false);
    const hold1 = embedderManager.allocate(50);
    expect(hold1.isReleased).toBe(false);
    const vfs1 = hold1.vfsHold();
    embedderManager.stageForLane(200, hold1);
    const claimed = embedderManager.claimOrAllocate(200, 50);
    expect(claimed.hold).toBe(hold1);
    expect(claimed.preAttachedVfs).toBe(true);
    hold1.retain("guest");
    hold1.settleGuest(true);
    vfs1.release();
    expect(hold1.isReleased).toBe(true);
    expect(reservations.snapshot().reservedBytes).toBe(PARK_LANE_BYTES);

    const privateManager = new ThreadParkManager(reservations, () => true);
    const hold2 = privateManager.allocate(51);
    const hold3 = privateManager.allocate(52);
    hold2.retain("guest");
    hold3.retain("guest");
    privateManager.exposePid(51);
    privateManager.exposeAll();
    hold2.settleGuest(true);
    hold3.settleGuest(true);
    expect(hold2.isReleased).toBe(true);
    expect(hold3.isReleased).toBe(true);
    expect(reservations.snapshot().reservedBytes).toBe(3 * PARK_LANE_BYTES);
  });

  test("dropped queued image in ProcessOwnerHost settles ThreadParkHold owner witness before Worker starts", () => {
    const reservations = makeBoundedReservations(1024 * 1024);
    const { host, transport, fakeIdentity, rootKey } = makeFakeOwnerFixture(reservations, () => {
      throw new Error("should not launch for queued command image");
    });
    const hold = new ThreadParkHold(reservations, transport.pid, false);
    hold.retain("owner");
    const { key } = host.registerImage(
      rootKey,
      transport,
      fakeIdentity,
      "command",
      host.allocateArea(),
      {
        parkLane: hold.sab,
        onSettled: () => hold.settle("owner"),
      },
    );
    expect(hold.isReleased).toBe(false);
    host.retireImage(key);
    expect(hold.isReleased).toBe(true);
  });

  test("defer stays held across runtime disposal and collection receipts until ALL managed recipients settle", () => {
    const { ledger, reservations, fireReceipts } = makeReceiptLedger(1024);
    const hold = new ThreadParkHold(reservations, 61, true);
    const vfs = hold.vfsHold();
    hold.retain("owner");
    hold.retain("guest");

    // Guest proves exit while owner and vfs still hold the park word -> must stay deferred!
    hold.settleGuest(true);
    reservations.dispose();
    fireReceipts();
    expect(ledger.snapshot().reservedBytes).toBe(PARK_LANE_BYTES);

    // Still deferred while vfs holds it after owner settles.
    hold.settle("owner", true);
    expect(ledger.snapshot().reservedBytes).toBe(PARK_LANE_BYTES);

    // Once all managed recipients settle, undefer lets finalization retire the exposed charge.
    vfs.release();
    expect(hold.isReleased).toBe(true);
    expect(ledger.snapshot().reservedBytes).toBe(0);
  });

  test("ProcessOwnerHost unproven exit proof transitions ThreadParkHold to permanent debt across disposal and finalization", async () => {
    const { ledger, reservations, fireReceipts } = makeReceiptLedger(1024 * 1024);
    const fakeWorker = {
      postMessage() {},
      terminate() {},
      onmessage: null,
      onerror: null,
      onmessageerror: null,
      dispatchEvent: () => true,
    } as unknown as Worker;

    const { host, transport, fakeIdentity, rootKey } = makeFakeOwnerFixture(
      reservations,
      () => fakeWorker,
    );
    const hold = new ThreadParkHold(reservations, transport.pid, false);
    hold.retain("owner");
    host.registerImage(rootKey, transport, fakeIdentity, "guest", host.allocateArea(), {
      parkLane: hold.sab,
      onSettled: (proven) => hold.settle("owner", proven),
    });

    // Stopping fakeWorker with no exit-proof source fails owner exit proof -> permanent park-lane debt.
    host.dispose();
    reservations.dispose();
    fireReceipts();
    expect(hold.isReleased).toBe(false);
    expect(ledger.snapshot().debtBytes).toBeGreaterThanOrEqual(PARK_LANE_BYTES);
  });

  test("SharedFilesystem unproven kernel exit proof transitions ThreadParkHold to permanent debt across disposal and finalization", async () => {
    const { ledger, reservations, fireReceipts } = makeReceiptLedger(1024 * 1024);
    const fs = new SharedFilesystem({ storage: "memory" });
    cleanups.push(() => fs.dispose().catch(ignoreError));
    await fs.ready();

    const hold = new ThreadParkHold(reservations, 77, false);
    const identity = fs.createIdentity();
    const conn = fs.connect(identity, null, undefined, hold.vfsHold());
    cleanups.push(() => conn.port.close());

    // Simulate permanent VFS kernel exit-proof failure (rejected proof promise from stopOwnedWorker).
    const host = Reflect.get(fs, "host") as {
      stopOwnedWorker: () => void | Promise<void>;
    };
    const origStop = host.stopOwnedWorker.bind(host);
    host.stopOwnedWorker = () => {
      try {
        origStop();
      } catch {
        /* ignore */
      }
      return Promise.reject(new Error("Kernel Worker exit is unproven"));
    };

    await fs.dispose().catch(() => {});
    reservations.dispose();
    fireReceipts();
    expect(hold.isReleased).toBe(false);
    expect(ledger.snapshot().debtBytes).toBe(PARK_LANE_BYTES);
  });

  test("both link profiles (standard Preview 1 and dynamic link-plan) spawn and exit cleanly with per-Worker park words", async () => {
    const exitWat = `
      (module
        (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
        (memory (export "memory") 1)
        (func (export "_start") (call $exit (i32.const 0)))
      )
    `;
    const [exitBytes, linked] = await Promise.all([
      compileWat("s1a-exit.wat", exitWat),
      groupLinkProgram(),
    ]);

    const runtime = createRuntime({
      filesystem: { storage: "memory" },
      memoryGroups: { maximumPages: 65536, stackBytes: 65536 },
      workers: {
        fs: new URL("../browser/fs-worker.ts", import.meta.url),
        processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url),
      },
    });
    cleanups.push(() => runtime.dispose());
    runtime.registerAdapter("preview1", (context, service) =>
      service.launchWorker(context, {
        worker: new URL("../browser/preview1-worker.ts", import.meta.url).href,
        request: {
          module: context.module,
          args: context.request.argv,
          env: context.request.env,
          interruptible: context.interruptible,
        },
      }),
    );
    runtime.registerAdapter("linked-preview1", (context, service) =>
      service.launchWorker<RuntimeWorkerRequest & { readonly linkPlan: SharedLinkPlan }>(context, {
        worker: new URL("./fixtures/exec-browser-worker.ts", import.meta.url).href,
        memoryGroup: "new",
        request: {
          module: linked.module,
          args: context.request.argv,
          env: context.request.env,
          linkPlan: linked.linkPlan,
        },
      }),
    );

    // 1. Standard Preview 1 link profile.
    await runtime.filesystem.writeFile("/bin/s1a-exit", exitBytes, { mode: 0o755 });
    runtime.registerProgram("/bin/s1a-exit", { adapter: "preview1", source: exitBytes });
    const p1 = await runtime.spawn("/bin/s1a-exit", []);
    const r1 = await p1.result;
    expect(r1.exit).toEqual({ kind: "exited", code: 0, status: 0 });

    // 2. Dynamic link-plan profile (`groupLinkProgram` + `memoryGroup: "new"`).
    await runtime.filesystem.writeFile("/bin/s1a-linked", exitBytes, { mode: 0o755 });
    runtime.registerProgram("/bin/s1a-linked", { adapter: "linked-preview1", source: exitBytes });
    const p2 = await runtime.spawn("/bin/s1a-linked", []);
    const r2 = await p2.result;
    expect(r2.exit).toEqual({ kind: "exited", code: 0, status: 0 });
  });

  test("async VFS attach preserves guest-armed WORD_REPLY_KICK_ARMED across resetLaneControlForAttach and wakes via port kick", async () => {
    const engine = new VfsEngine();
    await engine.mount({
      at: "/",
      driver: new TmpfsDriver({ volumeId: "s1a-attach-kick", budget: new TmpfsBudget(1 << 20) }),
      type: "tmpfs",
    });
    const supervisor = new LaneSupervisor();
    const dispatcher = new VfsKernelDispatcher(engine, supervisor, {
      useWaitAsyncDoorbell: false,
      doorbellRecheckMs: null,
    });
    cleanups.push(() => dispatcher.close());

    const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES);
    const ctrl = new Int32Array(sab);
    Atomics.store(ctrl, WORD_OWNER_EPOCH, 1);
    Atomics.store(ctrl, WORD_TARGET_GENERATION, 1);
    const ch = new MessageChannel();
    cleanups.push(() => {
      ch.port1.close();
      ch.port2.close();
    });

    // Simulate a dropped native waitAsync on the guest side so ONLY the port kick can wake attach.
    const client = new VfsGuestClient({
      laneId: 404,
      sab,
      doorbellPort: ch.port2,
      ownerEpoch: 1,
      caller: { uid: 1000, gid: 1000, groups: [], pid: 404, umask: 0o022 },
      attachGeneration: 1,
      replyRecheckMs: null,
    });
    cleanups.push(() => client.close());

    // Start async call BEFORE attachLane runs; force waitForSeqChangeAsync to rely purely on port kick.
    const portKickOnlyWait = (seq: number): Promise<void> => {
      Reflect.set(client, "portListening", false);
      const ensure = Reflect.get(client, "ensurePortListener") as () => void;
      ensure.call(client);
      const deferred = Promise.withResolvers<void>();
      const wake = () => {
        Reflect.set(client, "replyWake", undefined);
        Atomics.store(ctrl, WORD_REPLY_KICK_ARMED, 0);
        deferred.resolve();
      };
      Reflect.set(client, "replyWake", wake);
      Atomics.store(ctrl, WORD_REPLY_KICK_ARMED, 1);
      if (Atomics.load(ctrl, WORD_WAIT_SEQ) !== seq) wake();
      return deferred.promise;
    };
    Reflect.set(client, "waitForSeqChangeAsync", portKickOnlyWait);

    const pending = client.stat(encodeBytePath("/"));
    await Bun.sleep(5);
    expect(Atomics.load(ctrl, WORD_REPLY_KICK_ARMED)).toBe(1);

    const admitted = supervisor.registerExternalLane(404, sab);
    dispatcher.attachLane(admitted.view, ch.port1, {
      caller: { uid: 1000, gid: 1000, groups: [], pid: 404, umask: 0o022 },
      generation: 1,
    });
    const st = await Promise.race([
      pending,
      Bun.sleep(1500).then(() => {
        throw new Error("async VFS attach lost its reply port kick");
      }),
    ]);
    expect(st.kind).toBe("directory");
  });

  const setupConnectedVfsPark = async () => {
    const { ledger, reservations, fireReceipts } = makeReceiptLedger(1024 * 1024);
    const fs = new SharedFilesystem({ storage: "memory" });
    cleanups.push(() => fs.dispose().catch(ignoreError));
    await fs.ready();
    const identity = fs.createIdentity();
    const hold = new ThreadParkHold(reservations, identity.pid, false);
    const conn = fs.connect(identity, null, undefined, hold.vfsHold());
    cleanups.push(() => conn.port.close());
    await Bun.sleep(20);
    expect(ledger.snapshot().reservedBytes).toBe(PARK_LANE_BYTES);
    const settleAfterDispose = async () => {
      await fs.dispose();
      reservations.dispose();
      fireReceipts();
      expect(hold.isReleased).toBe(true);
      expect(ledger.snapshot().reservedBytes).toBe(0);
      expect(ledger.snapshot().debtBytes).toBe(0);
    };
    return { ledger, reservations, fs, identity, hold, settleAfterDispose };
  };

  test("refused VFS reconnect keeps previous park reservation tracked and settles it cleanly on proven kernel exit", async () => {
    const {
      ledger,
      reservations,
      fs,
      identity,
      hold: hold1,
      settleAfterDispose,
    } = await setupConnectedVfsPark();

    // Force the replacement attachGuestLane to reject with a clean refusal error.
    const host = Reflect.get(fs, "host") as {
      attachGuestLane: (...args: unknown[]) => Promise<void>;
    };
    const origAttach = host.attachGuestLane.bind(host);
    host.attachGuestLane = () => Promise.reject(new Error("refused replacement attach"));

    const hold2 = new ThreadParkHold(reservations, identity.pid, false);
    const conn2 = fs.connect(identity, null, undefined, hold2.vfsHold());
    cleanups.push(() => conn2.port.close());
    await Bun.sleep(20);
    host.attachGuestLane = origAttach;

    // Refused replacement released hold2 while keeping hold1 retained until proven kernel exit.
    expect(hold2.isReleased).toBe(true);
    expect(hold1.isReleased).toBe(false);
    expect(ledger.snapshot().reservedBytes).toBe(PARK_LANE_BYTES);
    await settleAfterDispose();
  });

  test("back-to-back superseded clean VFS refusals release both refused holds without stranding retainedParks", async () => {
    const {
      ledger,
      reservations,
      fs,
      identity,
      hold: hold1,
      settleAfterDispose,
    } = await setupConnectedVfsPark();

    const host = Reflect.get(fs, "host") as {
      attachGuestLane: (...args: unknown[]) => Promise<void>;
    };
    const origAttach = host.attachGuestLane.bind(host);
    const refusals: Array<(error: Error) => void> = [];
    host.attachGuestLane = () =>
      new Promise<void>((_, reject) => {
        refusals.push(reject);
      });

    const hold2 = new ThreadParkHold(reservations, identity.pid, false);
    const conn2 = fs.connect(identity, null, undefined, hold2.vfsHold());
    cleanups.push(() => conn2.port.close());
    const hold3 = new ThreadParkHold(reservations, identity.pid, false);
    const conn3 = fs.connect(identity, null, undefined, hold3.vfsHold());
    cleanups.push(() => conn3.port.close());
    host.attachGuestLane = origAttach;

    expect(refusals.length).toBe(2);
    refusals[0]!(new Error("superseded clean refusal"));
    refusals[1]!(new Error("latest clean refusal"));
    await Bun.sleep(20);

    expect(hold2.isReleased).toBe(true);
    expect(hold3.isReleased).toBe(true);
    expect(hold1.isReleased).toBe(false);
    expect(ledger.snapshot().reservedBytes).toBe(PARK_LANE_BYTES);
    await settleAfterDispose();
  });

  test("ambiguous VFS worker send keeps park hold retained until proven kernel exit", async () => {
    const { ledger, reservations, fireReceipts } = makeReceiptLedger(1024 * 1024);
    const fs = new SharedFilesystem({ storage: "memory" });
    cleanups.push(() => fs.dispose().catch(ignoreError));
    await fs.ready();

    const realWorker = Reflect.get(Reflect.get(fs, "host") as object, "worker") as Worker;
    const origPost = realWorker.postMessage.bind(realWorker);
    realWorker.postMessage = ((msg: unknown, transfer?: Transferable[]) => {
      origPost(msg, transfer as StructuredSerializeOptions | undefined);
      if (msg && typeof msg === "object" && Reflect.get(msg, "type") === "attachLane") {
        throw new Error("ambiguous wrapper threw after forwarding attachLane");
      }
    }) as Worker["postMessage"];

    const identity = fs.createIdentity();
    const hold = new ThreadParkHold(reservations, identity.pid, false);
    const conn = fs.connect(identity, null, undefined, hold.vfsHold());
    cleanups.push(() => conn.port.close());
    await Bun.sleep(25);
    realWorker.postMessage = origPost;

    // Ambiguous send may have been mapped by the kernel, so the hold must stay retained.
    expect(hold.isReleased).toBe(false);
    expect(ledger.snapshot().reservedBytes).toBe(PARK_LANE_BYTES);

    await fs.dispose();
    reservations.dispose();
    fireReceipts();
    expect(hold.isReleased).toBe(true);
    expect(ledger.snapshot().reservedBytes).toBe(0);
    expect(ledger.snapshot().debtBytes).toBe(0);
  });

  test("ProcessOwnerHost flush settles unsent image proven on root failure and unproven on ambiguous image send", async () => {
    const runStartupFailure = async (throwOnType: "root" | "image") => {
      const { ledger, reservations, fireReceipts } = makeReceiptLedger(1024 * 1024);
      const sentTypes: string[] = [];
      const fakeWorker = {
        postMessage(msg: unknown) {
          const type = msg && typeof msg === "object" ? String(Reflect.get(msg, "type")) : "";
          sentTypes.push(type);
          if (type === throwOnType) throw new Error(`ambiguous wrapper failure on ${type}`);
        },
        terminate() {},
        onmessage: null,
        onerror: null,
        onmessageerror: null,
        dispatchEvent: () => true,
      } as unknown as Worker;

      const { host, transport, fakeIdentity, rootKey } = makeFakeOwnerFixture(
        reservations,
        () => fakeWorker,
      );
      const hold = new ThreadParkHold(reservations, transport.pid, false);
      const registerFailing = (extra?: {
        readonly parkLane: SharedArrayBuffer;
        readonly onAccepted: () => void;
        readonly onSettled: (proven: boolean) => void;
      }) =>
        host.registerImage(rootKey, transport, fakeIdentity, "guest", host.allocateArea(), extra);
      const attempt = () => registerOwnerWithThreadPark(hold, registerFailing);
      expect(attempt).toThrow();
      await expect(host.ownerExitProof).rejects.toThrow(/unproven/i);

      host.dispose();
      reservations.dispose();
      fireReceipts();
      return { sentTypes, released: hold.isReleased, debtBytes: ledger.snapshot().debtBytes };
    };

    // Case 1: root send fails during flush before image is ever attempted -> image is provably unsent.
    const rootCase = await runStartupFailure("root");
    expect(rootCase.sentTypes).toEqual(["doorbell", "root"]);
    expect(rootCase.released).toBe(true);
    expect(rootCase.debtBytes).toBe(0);

    // Case 2: image send itself fails ambiguously -> image transitions to permanent unproven debt.
    const imageCase = await runStartupFailure("image");
    expect(imageCase.sentTypes).toEqual(["doorbell", "root", "image"]);
    expect(imageCase.released).toBe(false);
    expect(imageCase.debtBytes).toBeGreaterThanOrEqual(PARK_LANE_BYTES);
  });

  test("wait_job blocks with Infinity when wake is registered/shared, and uses bounded rescan for unregistered callers", () => {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const sharedWake = new Int32Array(new SharedArrayBuffer(4));
    const independentWake = new Int32Array(new SharedArrayBuffer(4));

    const runCase = (opts: {
      readonly sharedServiceWake: boolean;
      readonly withRegisterJobWake: boolean;
    }): number[] => {
      let emptyChecks = 0;
      const seenTimeouts: number[] = [];
      const abi = new ProcessABI({
        pid: 1,
        processIdentity: { pid: 1, parentPid: 0 },
        signals: createLocalSignalTransport(),
        fs: undefined as never,
        memory: () => memory,
        descriptors: new DescriptorTable(),
        wake: opts.sharedServiceWake ? sharedWake : independentWake,
        wait: (timeout) => {
          seenTimeouts.push(timeout);
        },
        service: {
          wake: opts.sharedServiceWake ? sharedWake : undefined,
          registerJobWake: opts.withRegisterJobWake ? () => () => {} : undefined,
          jobEmpty: () => {
            emptyChecks++;
            return emptyChecks >= 2;
          },
          waitJob: () => ({ kind: "exited", code: 0, status: 0 }),
          jobOf: () => 1,
        } as unknown as ConstructorParameters<typeof ProcessABI>[0]["service"],
      });
      const rc = abi.imports.wait_job!(2, 0, 64);
      expect(rc).toBe(0);
      return seenTimeouts;
    };

    expect(runCase({ sharedServiceWake: true, withRegisterJobWake: false })).toEqual([Infinity]);
    expect(runCase({ sharedServiceWake: false, withRegisterJobWake: true })).toEqual([Infinity]);
    expect(runCase({ sharedServiceWake: false, withRegisterJobWake: false })).toEqual([10]);
  });
});
