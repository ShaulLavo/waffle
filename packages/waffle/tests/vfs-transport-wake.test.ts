import { describe, expect, test } from "bun:test";
import { countFastDispatch } from "./fixtures/dispatcher-probes.js";
import {
  FRAMED_WRITE_BYTES,
  type WakeGuestJob,
  type WakeGuestResult,
} from "./fixtures/vfs-wake-guest-worker.js";
import { ROOT_CALLER, TmpfsDriver, VfsEngine } from "../vfs/index.js";
import {
  DoorbellState,
  LANE_PAYLOAD_BYTES,
  LaneState,
  LaneSupervisor,
  VfsGuestClient,
  VfsKernelDispatcher,
  VfsOpcode,
  WORD_GUEST_FRAME_SEQ,
  WORD_STATE,
} from "../vfs/transport/index.js";
import {
  WORD_ARG0_HI,
  WORD_ARG0_LO,
  WORD_ARG1_HI,
  WORD_ARG1_LO,
  WORD_ARG2_HI,
  WORD_ARG2_LO,
  WORD_AUX_LEN,
  WORD_CANCEL,
  WORD_DOORBELL_STATE,
  WORD_ERRNO,
  WORD_FLAGS,
  WORD_FRAME_LEN,
  WORD_FRAME_SEQ,
  WORD_OPCODE,
  WORD_REQUEST_INCARNATION,
  WORD_RES_HI,
  WORD_RES_LO,
  loadI64,
  storeI64,
} from "../vfs/transport/lane-layout.js";

// A synchronous guest spins briefly after each call, and the kernel polls the same lane after
// each reply, so back-to-back calls skip both the futex wake and the doorbell event-loop hop.
// These tests drive that path from a real Worker and check what it must not break.

const enc = new TextEncoder();
const HANG_CAP_MS = 30_000;
/** Enough back-to-back calls that the kernel must cap its fast dispatches more than once. */
const BURST_CALLS = 4000;
const MAX_CALLS = 400_000;

/** Waits through host timer tasks, so a kernel that starves its event loop never gets here. */
async function waitUntil(pred: () => boolean, timeoutMs = HANG_CAP_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for a lane transition");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

function hostMessageRoundTrip(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(0);
  });
}

async function mountTmpfs(files: readonly string[]): Promise<VfsEngine> {
  const engine = new VfsEngine();
  await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) });
  const root = await engine.openRoot("/");
  for (const name of files) {
    const file = await root.open(name, { access: "write", create: true });
    await file.write(enc.encode(name));
    await file.close();
  }
  await root.close();
  return engine;
}

class GuestWorker {
  private readonly worker = new Worker(
    new URL("./fixtures/vfs-wake-guest-worker.ts", import.meta.url).href,
    { type: "module" },
  );

  run(job: Omit<WakeGuestJob, "progress">, port: MessagePort): Burst {
    const progress = new Int32Array(new SharedArrayBuffer(8));
    const done = new Promise<WakeGuestResult>((resolve, reject) => {
      this.worker.onmessage = (event: MessageEvent<WakeGuestResult>) => resolve(event.data);
      this.worker.onerror = (event) => reject(new Error(event.message));
    });
    this.worker.postMessage({ ...job, progress: progress.buffer }, [port]);
    return {
      calls: () => Atomics.load(progress, 0),
      stop: () => Atomics.store(progress, 1, 1),
      done: done.then((result) => {
        if (result.error) throw new Error(result.error);
        return result;
      }),
    };
  }

  terminate(): void {
    this.worker.terminate();
  }
}

interface Burst {
  calls(): number;
  stop(): void;
  readonly done: Promise<WakeGuestResult>;
}

function attachLane(
  supervisor: LaneSupervisor,
  dispatcher: VfsKernelDispatcher,
  pid: number,
): {
  readonly laneId: number;
  readonly sab: SharedArrayBuffer;
  readonly ownerEpoch: number;
  readonly port: MessagePort;
} {
  const lane = supervisor.admitLane();
  const channel = new MessageChannel();
  dispatcher.attachLane(lane.view, channel.port1, { caller: { ...ROOT_CALLER, pid } });
  return {
    laneId: lane.view.laneId,
    sab: lane.view.sab,
    ownerEpoch: lane.ownerEpoch,
    port: channel.port2,
  };
}

function startBurst(
  worker: GuestWorker,
  supervisor: LaneSupervisor,
  dispatcher: VfsKernelDispatcher,
  options: {
    readonly pid: number;
    readonly mode: WakeGuestJob["mode"];
    readonly path: string;
    readonly calls: number;
  },
): Burst & { readonly laneId: number } {
  const { port, ...lane } = attachLane(supervisor, dispatcher, options.pid);
  const burst = worker.run({ ...lane, ...options, maxCalls: MAX_CALLS }, port);
  return { ...burst, laneId: lane.laneId };
}

function ringRawDoorbell(ctrl: Int32Array, port: MessagePort): void {
  const prev = Atomics.compareExchange(
    ctrl,
    WORD_DOORBELL_STATE,
    DoorbellState.IDLE,
    DoorbellState.SCHEDULED,
  );
  if (prev === DoorbellState.IDLE) port.postMessage(0);
}

function postRawRequest(
  ctrl: Int32Array,
  port: MessagePort,
  request: {
    readonly inc: number;
    readonly opcode: number;
    readonly fd: number;
    readonly total: number;
    readonly frameLen: number;
  },
): void {
  Atomics.store(ctrl, WORD_OPCODE, request.opcode);
  Atomics.store(ctrl, WORD_FLAGS, 0);
  storeI64(ctrl, WORD_ARG0_LO, WORD_ARG0_HI, BigInt(request.fd));
  storeI64(ctrl, WORD_ARG1_LO, WORD_ARG1_HI, 0n);
  storeI64(ctrl, WORD_ARG2_LO, WORD_ARG2_HI, BigInt(request.total));
  Atomics.store(ctrl, WORD_FRAME_LEN, request.frameLen);
  Atomics.store(ctrl, WORD_AUX_LEN, 0);
  Atomics.store(ctrl, WORD_CANCEL, 0);
  Atomics.store(ctrl, WORD_GUEST_FRAME_SEQ, 0);
  Atomics.store(ctrl, WORD_REQUEST_INCARNATION, request.inc);
  Atomics.store(ctrl, WORD_STATE, LaneState.REQUEST_READY);
  ringRawDoorbell(ctrl, port);
}

/** Hand the kernel write frame `seq` of `len` bytes, as `sendNextWriteFrame` does. */
function sendWriteFrame(ctrl: Int32Array, seq: number, len: number): void {
  Atomics.store(ctrl, WORD_FRAME_LEN, len);
  Atomics.store(ctrl, WORD_GUEST_FRAME_SEQ, seq);
  const prev = Atomics.compareExchange(
    ctrl,
    WORD_STATE,
    LaneState.FRAME_TO_GUEST,
    LaneState.FRAME_FROM_GUEST,
  );
  expect(prev).toBe(LaneState.FRAME_TO_GUEST);
}

function frameRequested(ctrl: Int32Array, seq: number): boolean {
  return (
    Atomics.load(ctrl, WORD_STATE) === LaneState.FRAME_TO_GUEST &&
    Atomics.load(ctrl, WORD_FRAME_SEQ) === seq
  );
}

describe("VFS reply wake: guest spin and kernel poll", () => {
  for (const useWaitAsyncDoorbell of [false, true]) {
    test(
      `a busy synchronous lane leaves room for a cold lane and host tasks (waitAsync doorbell: ${useWaitAsyncDoorbell})`,
      async () => {
        const engine = await mountTmpfs(["hot.txt", "cold.txt"]);
        const supervisor = new LaneSupervisor({ ownerEpoch: 21 });
        const dispatcher = new VfsKernelDispatcher(engine, supervisor, { useWaitAsyncDoorbell });
        const counts = countFastDispatch(dispatcher);
        const worker = new GuestWorker();
        const cold = attachLane(supervisor, dispatcher, 41);
        const coldGuest = new VfsGuestClient({
          laneId: cold.laneId,
          sab: cold.sab,
          doorbellPort: cold.port,
          ownerEpoch: cold.ownerEpoch,
          caller: { ...ROOT_CALLER, pid: 41 },
        });
        try {
          const hot = startBurst(worker, supervisor, dispatcher, {
            pid: 40,
            mode: "open-close",
            path: "/hot.txt",
            calls: 0,
          });
          await waitUntil(() => hot.calls() >= BURST_CALLS);

          // While the hot lane keeps calling: a cold lane's call, host messages and a host write.
          await hostMessageRoundTrip();
          const fd = await coldGuest.open("/cold.txt", { access: "read" });
          expect((await coldGuest.stat("/cold.txt")).size).toBe(8n);
          await coldGuest.closeFd(fd);
          const root = await engine.openRoot("/");
          const file = await root.open("host.txt", { access: "write", create: true });
          await file.write(enc.encode("host"));
          await file.close();
          await root.close();
          const atCold = hot.calls();
          await waitUntil(() => hot.calls() >= atCold + BURST_CALLS);
          hot.stop();

          const result = await hot.done;
          expect(result).toMatchObject({ ownerLost: false, capped: false });
          expect(result.calls).toBeGreaterThan(atCold);
          // The poll path ran, and its cap handed control back to the event loop.
          const { polledHits, deferred } = counts();
          expect(polledHits).toBeGreaterThan(64);
          expect(deferred).toBeGreaterThan(0);
        } finally {
          worker.terminate();
          coldGuest.close();
          await dispatcher.close();
        }
      },
      HANG_CAP_MS * 2,
    );
  }

  test(
    "owner loss wakes a synchronous lane in the middle of a burst",
    async () => {
      const engine = await mountTmpfs(["hot.txt"]);
      const supervisor = new LaneSupervisor({ ownerEpoch: 22 });
      const dispatcher = new VfsKernelDispatcher(engine, supervisor, {
        useWaitAsyncDoorbell: true,
      });
      const worker = new GuestWorker();
      try {
        const hot = startBurst(worker, supervisor, dispatcher, {
          pid: 50,
          mode: "open-close",
          path: "/hot.txt",
          calls: 0,
        });
        await waitUntil(() => hot.calls() >= 500);
        supervisor.terminateOwner("simulated kernel crash");
        const result = await hot.done;
        expect(result).toMatchObject({ ownerLost: true, capped: false });
      } finally {
        worker.terminate();
        await dispatcher.close();
      }
    },
    HANG_CAP_MS * 2,
  );

  test(
    "lanes reattached and detached rapidly beside a busy lane never run a stale dispatch",
    async () => {
      const engine = await mountTmpfs(["hot.txt", "churn.txt"]);
      const supervisor = new LaneSupervisor({ ownerEpoch: 23, maxLanes: 4 });
      const dispatcher = new VfsKernelDispatcher(engine, supervisor, {
        useWaitAsyncDoorbell: true,
      });
      const counts = countFastDispatch(dispatcher);
      const busyWorker = new GuestWorker();
      const churnWorker = new GuestWorker();
      try {
        const busy = startBurst(busyWorker, supervisor, dispatcher, {
          pid: 60,
          mode: "open-close",
          path: "/hot.txt",
          calls: 0,
        });
        await waitUntil(() => busy.calls() >= 500);
        for (let round = 0; round < 40; round++) {
          // Every fourth round detaches while the lane is mid-burst; the rest finish first.
          const midBurst = round % 4 === 3;
          const churn = startBurst(churnWorker, supervisor, dispatcher, {
            pid: 61,
            mode: "open-close",
            path: "/churn.txt",
            calls: midBurst ? 0 : 200,
          });
          if (midBurst) await waitUntil(() => churn.calls() >= 50);
          else await churn.done;
          await dispatcher.detachLaneSettled(churn.laneId);
          const result = await churn.done;
          expect(result.ownerLost).toBe(midBurst);
          if (!midBurst) expect(result.calls).toBe(200);
        }
        busy.stop();
        expect(await busy.done).toMatchObject({ ownerLost: false, capped: false });
        expect(counts().deferred).toBeGreaterThan(0);
      } finally {
        busyWorker.terminate();
        churnWorker.terminate();
        await dispatcher.close();
      }
    },
    HANG_CAP_MS * 2,
  );

  test(
    "signals cancel back-to-back framed writes without stranding the lane",
    async () => {
      const engine = await mountTmpfs([]);
      const supervisor = new LaneSupervisor({ ownerEpoch: 24 });
      const dispatcher = new VfsKernelDispatcher(engine, supervisor, {
        useWaitAsyncDoorbell: true,
      });
      const worker = new GuestWorker();
      try {
        const writes = startBurst(worker, supervisor, dispatcher, {
          pid: 70,
          mode: "framed-write",
          path: "/framed.bin",
          calls: 400,
        });
        let finished = false;
        void writes.done.finally(() => {
          finished = true;
        });
        // Deliver signals between host tasks while the lane moves through frames and replies.
        while (!finished) {
          dispatcher.processTable.deliverSignal(70, 2);
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        const result = await writes.done;
        expect(result).toMatchObject({ calls: 400, ownerLost: false, capped: false });
        // A cancelled write publishes exactly the frames it accepted, or nothing.
        const allowed = ["EINTR", String(LANE_PAYLOAD_BYTES), String(2 * LANE_PAYLOAD_BYTES)];
        allowed.push(String(FRAMED_WRITE_BYTES));
        for (const key of Object.keys(result.outcomes)) expect(allowed).toContain(key);
      } finally {
        worker.terminate();
        await dispatcher.close();
      }
    },
    HANG_CAP_MS * 2,
  );

  test("a cancel landing with the last write frame settles, and the next call is not cancelled", async () => {
    const engine = await mountTmpfs([]);
    const supervisor = new LaneSupervisor({ ownerEpoch: 25 });
    const dispatcher = new VfsKernelDispatcher(engine, supervisor);
    const observerLane = attachLane(supervisor, dispatcher, 80);
    const observer = new VfsGuestClient({
      laneId: observerLane.laneId,
      sab: observerLane.sab,
      doorbellPort: observerLane.port,
      ownerEpoch: observerLane.ownerEpoch,
      caller: { ...ROOT_CALLER, pid: 80 },
    });
    const raw = supervisor.admitLane();
    const rawChannel = new MessageChannel();
    dispatcher.attachLane(raw.view, rawChannel.port1, { caller: { ...ROOT_CALLER, pid: 80 } });
    const ctrl = raw.view.ctrl;
    try {
      const fd = await observer.open("/last-frame.bin", { access: "readwrite", create: true });
      const total = 2 * LANE_PAYLOAD_BYTES + 1000;
      postRawRequest(ctrl, rawChannel.port2, {
        inc: 1,
        opcode: VfsOpcode.WRITE,
        fd,
        total,
        frameLen: LANE_PAYLOAD_BYTES,
      });
      await waitUntil(() => frameRequested(ctrl, 2));
      sendWriteFrame(ctrl, 2, LANE_PAYLOAD_BYTES);
      ringRawDoorbell(ctrl, rawChannel.port2);
      await waitUntil(() => frameRequested(ctrl, 3));
      // The final frame and the cancel arrive together, as the kernel turns to its reply.
      sendWriteFrame(ctrl, 3, 1000);
      Atomics.store(ctrl, WORD_CANCEL, 1);
      ringRawDoorbell(ctrl, rawChannel.port2);
      await waitUntil(() => Atomics.load(ctrl, WORD_STATE) === LaneState.DONE);
      expect(Atomics.load(ctrl, WORD_ERRNO)).toBe(0);
      const written = loadI64(ctrl, WORD_RES_LO, WORD_RES_HI);
      expect([BigInt(2 * LANE_PAYLOAD_BYTES), BigInt(total)]).toContain(written);
      expect((await observer.stat("/last-frame.bin")).size).toBe(written);

      // The next request on the same lane clears the stale cancel and completes.
      postRawRequest(ctrl, rawChannel.port2, {
        inc: 2,
        opcode: VfsOpcode.WRITE,
        fd,
        total: 1000,
        frameLen: 1000,
      });
      await waitUntil(() => Atomics.load(ctrl, WORD_STATE) === LaneState.DONE);
      expect(Atomics.load(ctrl, WORD_ERRNO)).toBe(0);
      expect(loadI64(ctrl, WORD_RES_LO, WORD_RES_HI)).toBe(1000n);
      await observer.closeFd(fd);
    } finally {
      rawChannel.port2.close();
      observer.close();
      await dispatcher.close();
    }
  });
});
