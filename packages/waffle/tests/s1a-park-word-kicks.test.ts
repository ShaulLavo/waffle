import { afterEach, describe, expect, test } from "bun:test";
import { Wasi } from "../core/wasi.js";
import { DescriptorTable, type Stream } from "../core/descriptors.js";
import { RIGHTS_ALL } from "../core/rights.js";
import {
  bytes,
  declareSharedMemoryPlatform,
  SharedMemoryAdmissionError,
  SharedMemoryLedger,
} from "../memory/reservations.js";
import { ThreadParkHold, ThreadParkManager } from "../browser/process-broker/thread-park.js";
import { ProcessOwnerHost } from "../browser/process-broker/process-owner.js";
import {
  KernelSocketEndpoint,
  KernelSocketTable,
  NetDomain,
  NetProtocol,
  NetType,
} from "../browser/net/endpoints.js";
import { NetNamespace } from "../browser/net/namespace.js";
import { ProcessABI } from "../proc/abi.js";
import { controlLoad, controlStore } from "../proc/control.js";
import { PipePublicationRegistry } from "../proc/pipes.js";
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
import { SequenceWait } from "../proc/owner/wake.js";
import { setSignalDisposition, SignalDisposition, SIGNAL_PENDING } from "../proc/signals.js";
import { ProcessSupervisor } from "../proc/supervisor.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { Signal } from "../proc/types.js";
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.js";
import { VfsEngine } from "../vfs/engine.js";
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js";
import { VfsGuestClient } from "../vfs/transport/guest-client.js";
import { VfsKernelDispatcher } from "../vfs/transport/kernel-dispatcher.js";
import {
  LANE_TOTAL_BYTES,
  LaneState,
  VfsOwnerLostError,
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
  WORD_WATCH_CELLS_BASE,
  WORD_WATCH_KICK_ARMED,
} from "../vfs/transport/lane-layout.js";
import { LaneSupervisor } from "../vfs/transport/supervisor.js";
import { encodeBytePath } from "../vfs/bytes.js";
import { VfsRuntimeClient, wakeVfsLaneLost } from "../vfs/runtime-bridge.js";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { NetConnectError, type NetOutboundStream } from "../browser/net/outbound.js";
import { guestModule } from "./fixtures/publication-wasm.js";

const cleanups: (() => void | Promise<void>)[] = [];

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

  test("abrupt kick-producer stop after clearing KICK_ARMED does not strand a second live lane once retired", async () => {
    dropSequenceWaits();
    const doorbellSab = new SharedArrayBuffer(OWNER_DOORBELL_BYTES);
    const doorbellView = new Int32Array(doorbellSab);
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

    const servedKeys: number[] = [];
    const doorbell = new OwnerDoorbell(
      doorbellSab,
      (key, req) => {
        servedKeys.push(key);
        const lane = key === 1 ? new OwnerLaneView(areaA) : new OwnerLaneView(areaB);
        lane.complete(req.id, key * 10);
      },
      null, // backstop disabled
    );
    cleanups.push(() => doorbell.stop());

    doorbell.add(1, new OwnerLaneView(areaA), chA.port1);
    doorbell.add(2, new OwnerLaneView(areaB), chB.port1);
    await waitUntil(
      () => Atomics.load(doorbellView, OWNER_DOORBELL_KICK_ARMED) === 1,
      "kick armed",
    );

    // Producer A wins CAS(KICK_ARMED: 1 -> 0) and is terminated BEFORE posting its kick.
    expect(Atomics.compareExchange(doorbellView, OWNER_DOORBELL_KICK_ARMED, 1, 0)).toBe(1);
    Atomics.add(doorbellView, OWNER_DOORBELL_SEQ, 1);

    // Producer B publishes while KICK_ARMED === 0 (no kick posted) and waitAsync is dropped.
    const guestB = new OwnerRequestLane(areaB, doorbellSab, chB.port2);
    const idB = guestB.publish(new Uint8Array([9]));

    await Bun.sleep(15);
    expect(guestB.result(idB)).toBeUndefined();

    // Producer A retires -> delete + rescan unsticks Producer B without any backstop timer.
    doorbell.delete(1);
    doorbell.rescan();
    await waitUntil(
      () => guestB.result(idB) === 20,
      "lane B served after producer A retirement rescan",
    );
    expect(servedKeys).toEqual([2]);
    expect(doorbell.stats.backstopFinds).toBe(0);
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

  test("Page-side VFS owner loss wakes parked async guest and parked authority LaneKernel immediately without backstops", async () => {
    dropSequenceWaits();
    const sabGuest = new SharedArrayBuffer(LANE_TOTAL_BYTES);
    const ctrlGuest = new Int32Array(sabGuest);
    Atomics.store(ctrlGuest, WORD_OWNER_EPOCH, 1);
    const chGuest = new MessageChannel();
    cleanups.push(() => {
      chGuest.port1.close();
      chGuest.port2.close();
    });

    const guest = new VfsGuestClient({
      laneId: 21,
      sab: sabGuest,
      doorbellPort: chGuest.port2,
      ownerEpoch: 1,
      caller: { uid: 1000, gid: 1000, groups: [], pid: 21, umask: 0o022 },
      replyRecheckMs: null,
    });
    cleanups.push(() => guest.close());

    const pendingGuest = guest.stat(encodeBytePath("/never"));
    await waitUntil(
      () => Atomics.load(ctrlGuest, WORD_REPLY_KICK_ARMED) === 1,
      "guest async reply parked",
    );
    wakeVfsLaneLost({ sab: sabGuest });
    guest.notifyOwnerLost();
    await expect(pendingGuest).rejects.toBeInstanceOf(VfsOwnerLostError);

    // Authority LaneKernel parked with tick=null wakes immediately on notifyOwnerLost().
    const sabAuth = new SharedArrayBuffer(LANE_TOTAL_BYTES);
    const ctrlAuth = new Int32Array(sabAuth);
    Atomics.store(ctrlAuth, WORD_OWNER_EPOCH, 1);
    const chAuth = new MessageChannel();
    cleanups.push(() => {
      chAuth.port1.close();
      chAuth.port2.close();
    });
    const auth = new LaneKernel(sabAuth, 1, undefined, null, chAuth.port2);
    cleanups.push(() => auth.stopped());
    const pendingAuth = auth.spawnFds(1, 2, [0]);
    await waitUntil(
      () => Atomics.load(ctrlAuth, WORD_REPLY_KICK_ARMED) === 1,
      "authority reply parked",
    );
    wakeVfsLaneLost({ sab: sabAuth });
    auth.notifyOwnerLost();
    await expect(pendingAuth).rejects.toBeInstanceOf(KernelLaneLost);
  });

  test("mixed VFS-watch wake routes WORD_WATCH_KICK_ARMED -> watch-wake -> SharedFilesystem.onWatchWake", async () => {
    const fs = new SharedFilesystem({ storage: "memory" });
    cleanups.push(() => fs.dispose());
    await fs.ready();
    await fs.mkdirp("/watched");

    const identity = fs.createIdentity();
    const conn = fs.connect(identity);
    cleanups.push(() => conn.port.close());

    const wokenLanes: number[] = [];
    const stopWatch = fs.onWatchWake((laneId) => {
      wokenLanes.push(laneId);
    });
    cleanups.push(stopWatch);

    const ctrl = new Int32Array(identity.sab, 0, 64);
    const watchSeqIndex = WORD_WATCH_CELLS_BASE + 3;
    const watchBefore = Atomics.load(ctrl, watchSeqIndex);
    const client = new VfsRuntimeClient(conn);
    cleanups.push(() => client.dispose());
    const dirHandle = client.preopen("/watched");
    const watchId = client.watches!.open(dirHandle, false, 0);
    expect(watchId).toBeGreaterThan(0);

    const disarm = client.watches!.armWatchKick!();
    cleanups.push(disarm);
    expect(Atomics.load(ctrl, WORD_WATCH_KICK_ARMED)).toBe(1);
    await fs.writeFile("/watched/a.txt", new Uint8Array([65]));

    await waitUntil(() => wokenLanes.includes(conn.laneId), "watch-wake delivered to page");
    expect(Atomics.load(ctrl, watchSeqIndex)).toBeGreaterThan(watchBefore);
    expect(Atomics.load(ctrl, WORD_WATCH_KICK_ARMED)).toBe(0);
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
    const transport = createWorkerProcessTransport({ capacity: 8 });
    const state = workerProcessState(transport);
    const park = new Int32Array(new SharedArrayBuffer(4));
    const memory = new WebAssembly.Memory({ initial: 1 });
    const spawnJson = JSON.stringify({
      executable: "/bin/true",
      argv: ["/bin/true"],
      env: {},
      cwd: "/",
      job: -1,
      fds: [],
    });
    new Uint8Array(memory.buffer).set(new TextEncoder().encode(spawnJson), 256);

    const events: string[] = [];
    let attempt = 0;
    let stopped = false;
    let pollCalls = 0;

    const abi = new ProcessABI({
      memory: () => memory,
      descriptors: new DescriptorTable(),
      fs: {} as never,
      pid: transport.pid,
      processIdentity: state.processIdentity,
      signals: state.signals,
      wake: state.wake,
      park,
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
      service: {
        pid: transport.pid,
        wake: state.wake,
        spawn: () => {
          throw new Error("unused");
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
      } as never,
    });

    const childPid = abi.imports.spawn!(256, spawnJson.length);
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
    const origWait = Atomics.wait;
    (Atomics as unknown as { wait: unknown }).wait = (arr: Int32Array, idx: number) => {
      const inc = Atomics.load(ctrl, WORD_REQUEST_INCARNATION);
      Atomics.store(ctrl, WORD_REPLY_INCARNATION, inc);
      Atomics.store(ctrl, WORD_ERRNO, 0);
      Atomics.store(ctrl, WORD_RES_LO, 0);
      Atomics.store(ctrl, WORD_RES_HI, 0);
      Atomics.store(ctrl, WORD_FRAME_LEN, 0);
      Atomics.store(ctrl, WORD_STATE, LaneState.DONE);
      Atomics.add(arr, idx, 1);
      return "ok";
    };

    try {
      client.flockSync(3, "exclusive", true, {
        isJobStopped: () => true,
        parkIfJobStopped: () => {
          parkedAfterCommit = true;
          laneStateAtPark = Atomics.load(ctrl, WORD_STATE);
        },
      });
      expect(parkedAfterCommit).toBe(true);
      expect(laneStateAtPark).toBe(LaneState.IDLE);
    } finally {
      (Atomics as unknown as { wait: typeof Atomics.wait }).wait = origWait;
    }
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

  test("managed private 3-way holds refund exact 4 bytes only after vfs, owner, and proven guest all settle", () => {
    const reservations = makeBoundedReservations(1024);
    const manager = new ThreadParkManager(reservations, () => true);
    const baseline = reservations.snapshot().reservedBytes;

    const hold = manager.allocate(20);
    expect(reservations.snapshot().reservedBytes).toBe(baseline + 4);
    const vfs = hold.vfsHold();
    hold.retain("owner");
    hold.retain("guest");

    hold.settle("owner");
    expect(reservations.snapshot().reservedBytes).toBe(baseline + 4);
    hold.settleGuest(true);
    expect(reservations.snapshot().reservedBytes).toBe(baseline + 4);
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
    expect(reservations.snapshot().reservedBytes).toBe(baseline + 8);

    outgoing.settleGuest(true);
    expect(outgoing.isReleased).toBe(true);
    expect(incoming.isReleased).toBe(false);
    expect(reservations.snapshot().reservedBytes).toBe(baseline + 4);

    incoming.settleGuest(true);
    expect(incoming.isReleased).toBe(true);
    expect(reservations.snapshot().reservedBytes).toBe(baseline);
  });

  test("failed stop (unmapped=false) permanently retains 4 bytes as debt", () => {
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
    expect(reservations.snapshot().debtBytes).toBe(4);
    expect(reservations.snapshot().reservedBytes).toBe(4);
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
    expect(reservations.snapshot().reservedBytes).toBe(4);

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
    expect(reservations.snapshot().reservedBytes).toBe(12);
  });

  test("dropped queued image in ProcessOwnerHost settles ThreadParkHold owner witness before Worker starts", () => {
    const reservations = makeBoundedReservations(1024 * 1024);
    const host = new ProcessOwnerHost({
      worker: () => {
        throw new Error("should not launch for queued command image");
      },
      allocate: (len) =>
        reservations.buffer("control", { kind: "fixed-buffer", length: bytes(len) }),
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
});
