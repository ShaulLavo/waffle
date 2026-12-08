import { expect, setDefaultTimeout, test } from "bun:test";
import { BrowserProcessBroker } from "../browser/process-broker.js";
import type { OwnerControlMessage, OwnerPageMessage } from "../proc/owner/service.js";
import type { OwnerSpawnStep } from "../proc/owner/spawn.js";
import { createRuntime, type Runtime } from "../runtime.js";
import { InProcessOwnerWorker } from "./owner-page-helpers.js";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

setDefaultTimeout(SUBPROCESS_TEST_MS);

const FS_WORKER = new URL("../browser/fs-worker.ts", import.meta.url);
const MODULE_BYTES = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
const PHASE_PENDING = 1;
const PHASE_CLAIMED = 2;
const PHASE_DONE = 3;
const PHASE_CANCELLED = 4;

type LaneState = { readonly id: number; readonly phase: number };

function laneState(lane: SharedArrayBuffer): LaneState {
  const word = Atomics.load(new BigInt64Array(lane, 0, 1), 0);
  return { id: Number(word >> 8n), phase: Number(word & 0xffn) };
}

async function waitUntil(predicate: () => boolean, failureMessage: string): Promise<void> {
  const deadline = AbortSignal.timeout(5000);
  for (;;) {
    if (predicate()) return;
    if (deadline.aborted) throw new Error(failureMessage);
    await Bun.sleep(1);
  }
}

async function waitForLaneState(lane: SharedArrayBuffer, expected: LaneState): Promise<void> {
  await waitUntil(() => {
    const current = laneState(lane);
    return current.id === expected.id && current.phase === expected.phase;
  }, `lane did not reach id=${expected.id} phase=${expected.phase}`);
}

class ControllableOwnerWorker extends InProcessOwnerWorker {
  private holdImages: boolean;
  private readonly heldImages = new Map<number, Extract<OwnerControlMessage, { type: "image" }>>();

  constructor(
    private readonly hooks: {
      readonly holdImages?: boolean;
      readonly barrier?: (step: OwnerSpawnStep) => Promise<void> | void;
      readonly onLane: (lane: SharedArrayBuffer) => void;
      readonly onTtyOpened: () => void;
    },
  ) {
    super({
      barrier: hooks.barrier,
      beforePost: (message: OwnerPageMessage) => {
        if (message.type === "host-tty-opened") hooks.onTtyOpened();
      },
    });
    this.holdImages = hooks.holdImages ?? false;
  }

  override handle(message: OwnerControlMessage): void {
    if (message.type === "image") {
      this.hooks.onLane(message.lane);
      if (this.holdImages) {
        this.heldImages.set(message.key, message);
        return;
      }
    }
    if (message.type === "retire-image") {
      this.heldImages.delete(message.key);
    }
    super.handle(message);
  }

  releaseImages(): void {
    this.holdImages = false;
    const pending = Array.from(this.heldImages.values());
    this.heldImages.clear();
    for (const message of pending) super.handle(message);
  }
}

async function createFixture(options: {
  readonly holdImages?: boolean;
  readonly barrier?: (step: OwnerSpawnStep) => Promise<void> | void;
  readonly launch?: Parameters<Runtime["registerAdapter"]>[1];
}) {
  let owner: ControllableOwnerWorker | undefined;
  const firstLane = Promise.withResolvers<SharedArrayBuffer>();
  const ttyOpened = Promise.withResolvers<void>();
  const runtime = createRuntime({
    workers: { fs: FS_WORKER },
    filesystem: { storage: "memory" },
    processHost(hostOptions) {
      return new BrowserProcessBroker({
        ...hostOptions,
        processOwnerWorker: () => {
          owner = new ControllableOwnerWorker({
            holdImages: options.holdImages,
            barrier: options.barrier,
            onLane: (lane) => firstLane.resolve(lane),
            onTtyOpened: () => ttyOpened.resolve(),
          });
          return owner as unknown as Worker;
        },
      });
    },
  });
  const launch: Parameters<Runtime["registerAdapter"]>[1] =
    options.launch ??
    ((context) => {
      context.started();
      context.exit(0);
      return { terminate() {} };
    });
  runtime.registerAdapter("fixture", launch);
  runtime.registerProgram("/fixture", { adapter: "fixture", source: MODULE_BYTES });
  await runtime.filesystem.writeFile("/fixture", "", { mode: 0o755 });
  const service = await runtime.processes();
  const ready = await service.ready();
  return {
    runtime,
    livePids: () => Array.from(ready.table.values(), (record) => record.pid),
    waitLane: () => firstLane.promise,
    waitTtyOpened: () => ttyOpened.promise,
    releaseImages: () => {
      if (!owner) throw new Error("owner worker has not started");
      owner.releaseImages();
    },
  };
}

test("runtime.run with deadlineMs cancels a PENDING owner-lane spawn cleanly", async () => {
  const f = await createFixture({ holdImages: true });
  try {
    const running = f.runtime.run("/fixture", [], { deadlineMs: 200 });
    const lane = await f.waitLane();
    await waitForLaneState(lane, { id: 1, phase: PHASE_PENDING });
    const result = await running;
    expect(result).toMatchObject({ exit: null, stopRequested: "deadline" });
    expect(laneState(lane)).toEqual({ id: 1, phase: PHASE_CANCELLED });
    expect(f.livePids()).toEqual([]);
  } finally {
    await f.runtime.dispose();
  }
});

test("cmd.kill cancels a PENDING owner-lane spawn cleanly", async () => {
  const f = await createFixture({ holdImages: true });
  try {
    const cmd = f.runtime.spawn("/fixture", []);
    const lane = await f.waitLane();
    await waitForLaneState(lane, { id: 1, phase: PHASE_PENDING });
    const result = await cmd.kill();
    expect(result).toMatchObject({ exit: null, stopRequested: "kill" });
    expect(laneState(lane)).toEqual({ id: 1, phase: PHASE_CANCELLED });
    expect(f.livePids()).toEqual([]);
  } finally {
    await f.runtime.dispose();
  }
});

test("host RuntimeTerminal deadlineMs cancels a PENDING spawn, frees the lease, and runs a follow-up command", async () => {
  const f = await createFixture({ holdImages: true });
  try {
    const tty = f.runtime.openTerminal({ cols: 80, rows: 24 });
    const lane = await f.waitLane();
    await f.waitTtyOpened();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const first = f.runtime.run("/fixture", [], { terminal: tty, deadlineMs: 200 });
    await waitForLaneState(lane, { id: 1, phase: PHASE_PENDING });
    expect(await first).toMatchObject({ exit: null, stopRequested: "deadline" });
    expect(laneState(lane)).toEqual({ id: 1, phase: PHASE_CANCELLED });

    f.releaseImages();
    const second = await f.runtime.run("/fixture", [], { terminal: tty });
    expect(second.exit).toEqual({ kind: "exited", code: 0, status: 0 });
    expect(laneState(lane)).toEqual({ id: 2, phase: PHASE_DONE });

    tty.close();
    await waitUntil(() => f.livePids().length === 0, "terminal root did not retire");
    expect(f.livePids()).toEqual([]);
  } finally {
    await f.runtime.dispose();
  }
});

test("aborting after the owner CLAIMED the spawn waits for commit, then stops and joins the leader cleanly", async () => {
  const enteredPrepared = Promise.withResolvers<void>();
  const releasePrepared = Promise.withResolvers<void>();
  const f = await createFixture({
    holdImages: false,
    barrier: (step) => {
      if (step !== "prepared") return;
      enteredPrepared.resolve();
      return releasePrepared.promise;
    },
    launch: (context) => {
      context.started();
      return { terminate() {} };
    },
  });
  try {
    const cmd = f.runtime.spawn("/fixture", []);
    let settled = false;
    void cmd.result.finally(() => {
      settled = true;
    });
    await enteredPrepared.promise;
    const lane = await f.waitLane();
    expect(laneState(lane)).toEqual({ id: 1, phase: PHASE_CLAIMED });

    const killing = cmd.kill();
    await Bun.sleep(20);
    expect(settled).toBe(false);
    expect(laneState(lane)).toEqual({ id: 1, phase: PHASE_CLAIMED });

    releasePrepared.resolve();
    const result = await killing;
    expect(result.stopRequested).toBe("kill");
    expect(result.exit).not.toBeNull();
    expect(laneState(lane)).toEqual({ id: 1, phase: PHASE_DONE });
    expect(f.livePids()).toEqual([]);
  } finally {
    releasePrepared.resolve();
    await f.runtime.dispose();
  }
});

test("host RuntimeTerminal aborting after CLAIMED waits for commit, stops leader, and keeps terminal reusable", async () => {
  const enteredPrepared = Promise.withResolvers<void>();
  const releasePrepared = Promise.withResolvers<void>();
  let holdFirst = true;
  const f = await createFixture({
    holdImages: false,
    barrier: (step) => {
      if (step !== "prepared" || !holdFirst) return;
      holdFirst = false;
      enteredPrepared.resolve();
      return releasePrepared.promise;
    },
    launch: (context) => {
      context.started();
      if (context.request.argv[1] === "second") context.exit(0);
      return { terminate() {} };
    },
  });
  try {
    const tty = f.runtime.openTerminal({ cols: 80, rows: 24 });
    const lane = await f.waitLane();
    await f.waitTtyOpened();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const first = f.runtime.spawn("/fixture", ["first"], { terminal: tty });
    let settled = false;
    void first.result.finally(() => {
      settled = true;
    });
    await enteredPrepared.promise;
    expect(laneState(lane)).toEqual({ id: 1, phase: PHASE_CLAIMED });

    const killing = first.kill();
    await Bun.sleep(20);
    expect(settled).toBe(false);
    expect(laneState(lane)).toEqual({ id: 1, phase: PHASE_CLAIMED });

    releasePrepared.resolve();
    const firstResult = await killing;
    expect(firstResult.stopRequested).toBe("kill");
    expect(firstResult.exit).toEqual({ kind: "signaled", code: 9, status: 137 });
    expect(laneState(lane)).toEqual({ id: 1, phase: PHASE_DONE });

    const secondResult = await f.runtime.run("/fixture", ["second"], { terminal: tty });
    expect(secondResult.exit).toEqual({ kind: "exited", code: 0, status: 0 });
    expect(laneState(lane)).toEqual({ id: 2, phase: PHASE_DONE });

    tty.close();
    await waitUntil(() => f.livePids().length === 0, "terminal root did not retire");
    expect(f.livePids()).toEqual([]);
  } finally {
    releasePrepared.resolve();
    await f.runtime.dispose();
  }
});
