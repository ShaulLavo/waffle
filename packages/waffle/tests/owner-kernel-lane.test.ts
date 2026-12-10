import { afterEach, expect, test } from "bun:test";
import { WakeTick } from "../proc/owner/wake.js";
import { KernelLaneLost, LaneKernel, type KernelLaneStep } from "../proc/owner/kernel-lane.js";
import { wakeVfsLaneLost } from "../vfs/runtime-bridge.js";
import { collectGarbage } from "./collect-garbage.js";
import { VfsEngine } from "../vfs/engine.js";
import type { AuthorityRequest } from "../vfs/transport/authority-lane.js";
import { DOORBELL_RECHECK_MS, VfsKernelDispatcher } from "../vfs/transport/kernel-dispatcher.js";
import {
  AuthorityOpcode,
  DoorbellState,
  LANE_TOTAL_BYTES,
  LaneState,
  WORD_ARG0_HI,
  WORD_ARG0_LO,
  WORD_DOORBELL_STATE,
  WORD_FRAME_LEN,
  WORD_OPCODE,
  WORD_OWNER_EPOCH,
  WORD_REPLY_INCARNATION,
  WORD_REQUEST_INCARNATION,
  WORD_STATE,
  nativeLaneWordWait,
  type LaneWordWait,
} from "../vfs/transport/lane-layout.js";
import { LaneSupervisor } from "../vfs/transport/supervisor.js";

/** Far above every hang cap: no outcome below depends on the reply recheck backstop. */
const NO_RECHECK = 60_000;
const LANE = 7;
const cleanup: (() => unknown)[] = [];

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

/** A deferred reply the test releases. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

async function until(check: () => boolean): Promise<void> {
  for (let turn = 0; !check(); turn++) {
    if (turn > 2_000) throw new Error("condition never held");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

/** The production dispatcher serving one authority lane; `served` lists what reached `serve`. */
function authority(
  serve: (request: AuthorityRequest) => Promise<unknown> = async () => [],
  doorbellWait?: LaneWordWait,
) {
  const supervisor = new LaneSupervisor();
  const dispatcher = new VfsKernelDispatcher(
    new VfsEngine(),
    supervisor,
    doorbellWait ? { doorbellWait } : {},
  );
  cleanup.push(() => dispatcher.close());
  const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES);
  const ctrl = new Int32Array(sab);
  Atomics.store(ctrl, WORD_OWNER_EPOCH, supervisor.ownerEpoch);
  const served: AuthorityRequest[] = [];
  const admitted = supervisor.registerExternalLane(LANE, sab);
  dispatcher.attachAuthorityLane(admitted.view, (request) => {
    served.push(request);
    return serve(request);
  });
  const owner = (barrier?: (step: KernelLaneStep) => Promise<void> | void) =>
    new LaneKernel(sab, supervisor.ownerEpoch, barrier, new WakeTick(NO_RECHECK));
  return { dispatcher, sab, ctrl, served, owner };
}

/** The owner's publication, inline: frame, state CAS, doorbell CAS and its notify. */
function publishExit(ctrl: Int32Array, pid: number, incarnation: number): void {
  Atomics.store(ctrl, WORD_OPCODE, AuthorityOpcode.EXIT_PROCESS);
  Atomics.store(ctrl, WORD_ARG0_LO, pid);
  Atomics.store(ctrl, WORD_ARG0_HI, 0);
  Atomics.store(ctrl, WORD_FRAME_LEN, 0);
  Atomics.store(ctrl, WORD_REQUEST_INCARNATION, incarnation);
  const state = Atomics.load(ctrl, WORD_STATE);
  expect(Atomics.compareExchange(ctrl, WORD_STATE, state, LaneState.REQUEST_READY)).toBe(state);
  const doorbell = Atomics.compareExchange(
    ctrl,
    WORD_DOORBELL_STATE,
    DoorbellState.IDLE,
    DoorbellState.SCHEDULED,
  );
  if (doorbell === DoorbellState.IDLE) Atomics.notify(ctrl, WORD_DOORBELL_STATE, 1);
}

/** The dispatcher's default doorbell wait, able to publish once inside an arm. */
function injectableDoorbell() {
  const native = nativeLaneWordWait(DOORBELL_RECHECK_MS);
  let next: ((ctrl: Int32Array) => void) | undefined;
  const doorbellWait: LaneWordWait = (ctrl, index, value) => {
    const publish = next;
    next = undefined;
    publish?.(ctrl);
    return native(ctrl, index, value);
  };
  return {
    doorbellWait,
    /** Run `publish` once, inside the dispatcher's next doorbell arm and before its waiter exists. */
    publishInNextArm(publish: (ctrl: Int32Array) => void): void {
      next = publish;
    },
    get pending(): boolean {
      return next !== undefined;
    },
  };
}

test("a request published while the attach arms the first doorbell is served", async () => {
  // The owner holds the lane before the kernel admits it: it can publish after the attach read
  // the state as IDLE and before the first waiter exists.
  const doorbell = injectableDoorbell();
  doorbell.publishInNextArm((ctrl) => publishExit(ctrl, 3, 500));
  const lane = authority(undefined, doorbell.doorbellWait);
  await until(() => Atomics.load(lane.ctrl, WORD_REPLY_INCARNATION) === 500);
  expect(doorbell.pending).toBe(false);
  expect(lane.served).toEqual([{ type: "exitProcess", context: 3 }]);
});

test("a request published between the doorbell's idle CAS and its re-arm is served", async () => {
  const doorbell = injectableDoorbell();
  const lane = authority(undefined, doorbell.doorbellWait);
  await lane.owner().exitProcess(1);
  // The doorbell's waiter is armed again. Wake it with no request, and publish exactly in the
  // gap that pass leaves between its IDLE CAS and the re-arm, when no waiter exists.
  doorbell.publishInNextArm((ctrl) => publishExit(ctrl, 2, 1_000));
  Atomics.store(lane.ctrl, WORD_DOORBELL_STATE, DoorbellState.SCHEDULED);
  Atomics.notify(lane.ctrl, WORD_DOORBELL_STATE, 1);
  await until(() => Atomics.load(lane.ctrl, WORD_REPLY_INCARNATION) === 1_000);
  expect(doorbell.pending).toBe(false);
  expect(Atomics.load(lane.ctrl, WORD_STATE)).toBe(LaneState.DONE);
  expect(lane.served).toEqual([
    { type: "exitProcess", context: 1 },
    { type: "exitProcess", context: 2 },
  ]);
});

test("a reply landing between the owner's reply check and its park wakes it at once", async () => {
  const reply = gate();
  const lane = authority(async () => {
    await reply.opened;
    return [40, 41];
  });
  let parks = 0;
  const owner = lane.owner(async (step) => {
    if (step !== "waiting" || parks++ > 0) return;
    reply.open();
    await until(() => Atomics.load(lane.ctrl, WORD_STATE) === LaneState.DONE);
  });
  expect(await owner.spawnFds(10, 11, [3, 4], { taskPid: 11, parentTaskPid: 0 })).toEqual([40, 41]);
  expect(parks).toBe(1);
});

test("a reply to a parked owner wakes it", async () => {
  const reply = gate();
  const lane = authority(async () => {
    await reply.opened;
    return [50];
  });
  const parked = gate();
  const owner = lane.owner((step) => {
    if (step === "waiting") parked.open();
  });
  const spawned = owner.spawnFds(10, 11, [3], { taskPid: 11, parentTaskPid: 0 });
  await parked.opened;
  // The park follows the barrier synchronously; a macrotask later the owner is waiting.
  await new Promise((resolve) => setTimeout(resolve, 0));
  reply.open();
  expect(await spawned).toEqual([50]);
});

test("loss under a parked owner rejects its clone as published", async () => {
  // The kernel never answers; teardown releases it so the dispatcher's close can settle.
  const never = gate();
  const lane = authority(() => never.opened);
  cleanup.push(never.open);
  const parked = gate();
  const owner = lane.owner((step) => {
    if (step === "waiting") parked.open();
  });
  const spawned = owner.spawnFds(10, 11, [3], { taskPid: 11, parentTaskPid: 0 });
  await parked.opened;
  await new Promise((resolve) => setTimeout(resolve, 0));
  wakeVfsLaneLost({ sab: lane.sab });
  const error = await spawned.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(KernelLaneLost);
  expect((error as KernelLaneLost).published).toBe(true);
});

test("loss between the owner's state read and its CAS publishes nothing, nor anything queued", async () => {
  const lane = authority();
  const owner = lane.owner((step) => {
    if (step === "publishing") wakeVfsLaneLost({ sab: lane.sab });
  });
  const first = owner.spawnFds(10, 11, [3], { taskPid: 11, parentTaskPid: 0 }).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  // Queued behind the first call's turn: it must not publish over the lost lane either.
  const queued = owner.spawnFds(10, 12, [4], { taskPid: 12, parentTaskPid: 0 }).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  for (const error of [await first, await queued]) {
    expect(error).toBeInstanceOf(KernelLaneLost);
    expect((error as KernelLaneLost).published).toBe(false);
  }
  // The CAS refused: the lane still reads lost, so no kernel can take the frame.
  expect(Atomics.load(lane.ctrl, WORD_STATE)).toBe(LaneState.OWNER_LOST);
  expect(lane.served).toEqual([]);
});

test("an exit after loss stays pending until the kernel stop, and a clone fails at once", async () => {
  const lane = authority();
  const steps: KernelLaneStep[] = [];
  const owner = lane.owner((step) => {
    steps.push(step);
  });
  wakeVfsLaneLost({ sab: lane.sab });
  let exited = false;
  const exiting = owner.exitProcess(5).then(() => {
    exited = true;
  });
  const error = await owner.spawnFds(10, 11, [3], { taskPid: 11, parentTaskPid: 0 }).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect((error as KernelLaneLost).published).toBe(false);
  await until(() => steps.includes("held"));
  expect(exited).toBe(false);
  owner.stopped();
  await exiting;
  expect(exited).toBe(true);
  expect(lane.served).toEqual([]);
});

test("the owner's release waits for a parked clone to drop its view of the lane", async () => {
  // The kernel never answers; teardown releases it so the dispatcher's close can settle.
  const never = gate();
  const lane = authority(() => never.opened);
  cleanup.push(never.open);
  const parked = gate();
  const owner = lane.owner((step) => {
    if (step === "waiting") parked.open();
  });
  const order: string[] = [];
  const spawned = owner.spawnFds(10, 11, [3], { taskPid: 11, parentTaskPid: 0 }).then(
    () => order.push("clone resolved"),
    (thrown: unknown) =>
      order.push(`clone lost, published ${(thrown as KernelLaneLost).published}`),
  );
  await parked.opened;
  await new Promise((resolve) => setTimeout(resolve, 0));
  await owner.stopped().then(() => order.push("released"));
  await spawned;
  expect(order).toEqual(["clone lost, published true", "released"]);
});

test("a stopped lane keeps no view of its buffer while the owner still holds the lane", async () => {
  // The owner keeps its LaneKernel after the stop; only the lane's own view could pin the buffer.
  const held = (() => {
    const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES);
    return {
      kernel: new LaneKernel(sab, 1, undefined, new WakeTick(NO_RECHECK)),
      buffer: new WeakRef(sab),
    };
  })();
  await held.kernel.stopped();
  expect(await collectGarbage(() => held.buffer.deref() === undefined, 3_000)).toBe(true);
  expect(held.kernel).toBeInstanceOf(LaneKernel);
});
