import { expect, test } from "bun:test";
import { DescriptorTable } from "../core/descriptors.ts";
import {
  allocateOwnerRequestArea,
  OWNER_DOORBELL_BYTES,
  OwnerLaneView,
  OwnerRequestLane,
} from "../proc/owner/lane.ts";

const doorbell = () => new SharedArrayBuffer(OWNER_DOORBELL_BYTES);
const body = new Uint8Array([1]);
import { ProcessError } from "../proc/types.ts";
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  type WorkerProcessOwner,
  type WorkerProcessTransport,
} from "../proc/worker-client.ts";
import { fixtureSpawnRequest } from "./fixtures/spawn-request.ts";
import { createOwnerCommits, type OwnerHarness } from "./owner-harness.js";
import { readRecord } from "./owner-record.js";
import { OWNER_PROGRESS, watchdogRunning, type OwnerWatchMessage } from "./owner-watch.js";
import { SignalClaim } from "../proc/signals.js";
import { publishHostSpawn } from "../proc/owner/host-spawn.ts";
import { spawnBlocking } from "./support/spawn.ts";

/**
 * The spawn hang cap these tests give the watchdog: short enough to keep them quick (it polls
 * each second). It applies to one spawn request only; the owner thread's start keeps its own.
 */
const HANG_CAP = 300;
/** A hang cap on waiting for the watchdog, not a timing assertion. */
const SETTLE_MS = 20_000;

const codec = {
  export(): never {
    throw new Error("unused");
  },
  import(): never {
    throw new Error("unused");
  },
  discard() {},
};

/** The id of the request in a lane's state word. */
function requestOf(owner: WorkerProcessOwner): number {
  return Number(Atomics.load(new BigInt64Array(owner.lane, 0, 1), 0) >> 8n);
}

/**
 * Wait, up to the hang cap, for the watchdog's verdict on `request`: judged past the cap and
 * left alone as answered.
 */
async function untilSpared(owner: OwnerHarness, request: number): Promise<void> {
  expect(request).toBeGreaterThan(0);
  const capped = Date.now() + SETTLE_MS;
  while (owner.spared() !== request && Date.now() < capped) await Bun.sleep(20);
  expect(owner.spared()).toBe(request);
}

/** A threaded harness whose owner thread started, with the channels its start grants. */
async function started(...args: Parameters<typeof createOwnerCommits>) {
  const owner = createOwnerCommits(...args);
  return { owner, channel: await owner.ready() };
}

function parentClient(root: WorkerProcessTransport, processOwner: WorkerProcessOwner) {
  return new WorkerProcessClient({
    signalClaim: SignalClaim.MAIN,
    transport: root,
    descriptors: new DescriptorTable(),
    codec,
    postMessage() {},
    processOwner,
  });
}

test("a blocking spawn the owner never receives fails with the watchdog's record", async () => {
  const root = createWorkerProcessTransport({ pid: 1, job: 1, capacity: 3 });
  const { owner, channel: open } = await started(root, { thread: true, hangCap: HANG_CAP });
  // The request goes to a lane the owner does not scan, as if it never received it.
  const parent = parentClient(root, open(root, { lost: true }));
  let failure: unknown;
  try {
    spawnBlocking(parent, 1, fixtureSpawnRequest());
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(ProcessError);
  expect((failure as ProcessError).errno).toBe(29);
  const record = owner.hang();
  expect(record).toContain("stayed PENDING");
  expect(record).toContain("images registered: 1;");
  expect(record).toContain("spawn requests it prepared: 0;");
  expect(record).toContain("uncaught owner errors: 0;");
  expect(record).toContain("answered a probe within 5 s: yes");
  expect(() => owner.dispose()).toThrow(record!);
}, 30_000);

test("the watchdog leaves an answered spawn alone after the cap passes", async () => {
  const root = createWorkerProcessTransport({ pid: 1, job: 1, capacity: 3 });
  const { owner, channel: open } = await started(root, { thread: true, hangCap: HANG_CAP });
  const channel = open(root);
  // An idle lane, two watchdog polls past the cap, is never acknowledged: a stale verdict
  // must not stand in for the request's own.
  await Bun.sleep(HANG_CAP + 2500);
  expect(owner.spared()).toBe(0);
  const parent = parentClient(root, channel);
  const pid = spawnBlocking(parent, 1, fixtureSpawnRequest());
  expect(pid).toBeGreaterThan(0);
  // The watchdog acknowledges this answered request once the cap passed: never a hang.
  await untilSpared(owner, requestOf(channel));
  expect(owner.hang()).toBeUndefined();
  owner.dispose();
}, 30_000);

test("a spawn the owner finishes while the watchdog probes it is never faulted", async () => {
  const root = createWorkerProcessTransport({ pid: 1, job: 1, capacity: 3 });
  // The owner holds the claimed spawn until the watchdog probes, then finishes it before it
  // answers: the watchdog decides after the guest already read the child's pid.
  const { owner, channel: open } = await started(root, {
    thread: true,
    hangCap: HANG_CAP,
    holdUntilProbe: true,
  });
  const channel = open(root);
  const parent = parentClient(root, channel);
  const pid = spawnBlocking(parent, 1, fixtureSpawnRequest());
  expect(pid).toBeGreaterThan(0);
  // The verdict lost to the owner's completion; once the watchdog acknowledges this request,
  // it must not have recorded a hang or faulted.
  await untilSpared(owner, requestOf(channel));
  expect(owner.hang()).toBeUndefined();
  expect(Atomics.load(new Int32Array(owner.fault), 0)).toBe(0);
  owner.dispose();
}, 30_000);

test("an error that escapes the owner thread fails the harness's teardown with it", async () => {
  const root = createWorkerProcessTransport({ pid: 1, job: 1, capacity: 3 });
  const identity = root.identity;
  // The owner reads a malformed identity buffer; the guest's own transport stays valid.
  root.identity = new SharedArrayBuffer(4);
  const { owner, channel: open } = await started(root, { thread: true });
  root.identity = identity;
  const parent = parentClient(root, open(root));
  let failure: unknown;
  try {
    spawnBlocking(parent, 1, fixtureSpawnRequest());
  } catch (error) {
    failure = error;
  }
  expect((failure as ProcessError).errno).toBe(29);
  expect(owner.ownerError()).toContain("process identity buffer must contain two words");
  expect(() => owner.dispose()).toThrow("process identity buffer must contain two words");
}, 30_000);

test("the watchdog thread ends with the last harness that watches", () => {
  const first = createOwnerCommits(createWorkerProcessTransport({ pid: 1, job: 1 }), {
    thread: true,
  });
  const second = createOwnerCommits(createWorkerProcessTransport({ pid: 1, job: 1 }), {
    thread: true,
  });
  expect(watchdogRunning()).toBe(true);
  first.dispose();
  expect(watchdogRunning()).toBe(true);
  second.dispose();
  expect(watchdogRunning()).toBe(false);
});

test("a claimed request cancelled before the owner completes it never reads as finished", () => {
  const area = allocateOwnerRequestArea();
  const buffer = area.lane;
  const guest = new OwnerRequestLane(area, doorbell());
  const owner = new OwnerLaneView(area);
  const answered = guest.publish(body);
  expect(owner.claim()?.id).toBe(answered);
  owner.complete(answered, 42);
  expect(guest.result(answered)).toBe(42);

  const id = guest.publish(body);
  expect(owner.claim()?.id).toBe(id);
  // The watchdog's verdict: the exact claimed word becomes CANCELLED (phase 4).
  const state = new BigInt64Array(buffer, 0, 1);
  const claimed = (BigInt(id) << 8n) | 2n;
  expect(Atomics.compareExchange(state, 0, claimed, (BigInt(id) << 8n) | 4n)).toBe(claimed);
  owner.complete(id, 7);
  expect(guest.result(id)).toBeUndefined();
  expect(Atomics.load(state, 0)).toBe((BigInt(id) << 8n) | 4n);
  expect(new Int32Array(buffer)[2]).toBe(0);
});

const failing = new URL("./fixtures/owner-harness-failing.ts", import.meta.url);

test("an owner service that fails to load fails the start with its error", async () => {
  const root = createWorkerProcessTransport({ pid: 1, job: 1, capacity: 3 });
  const owner = createOwnerCommits(root, { thread: true, ownerModule: failing });
  // Before any guest could block on the owner: the start failure, not a hang.
  await expect(owner.ready()).rejects.toThrow("named owner start failure");
  expect(() => owner.dispose()).toThrow("named owner start failure");
}, 90_000);

test("an owner Worker that fails before its watch setup rejects its start with the error", async () => {
  const root = createWorkerProcessTransport({ pid: 1, job: 1, capacity: 3 });
  const owner = createOwnerCommits(root, { thread: true, ownerWorker: failing });
  await expect(owner.ready()).rejects.toThrow("named owner start failure");
  expect(() => owner.dispose()).toThrow("named owner start failure");
}, 90_000);

test("a channel before the owner thread started refuses at once, and the start still reports its failure", async () => {
  const root = createWorkerProcessTransport({ pid: 1, job: 1, capacity: 3 });
  const owner = createOwnerCommits(root, { thread: true, ownerWorker: failing });
  // Blocking here would keep this thread from receiving the Worker's error event.
  expect(() => owner.channel(root)).toThrow("a threaded owner's channels come from its ready()");
  await expect(owner.ready()).rejects.toThrow("named owner start failure");
  expect(() => owner.dispose()).toThrow("named owner start failure");
}, 90_000);

test("only the start's own result opens a channel, even once the owner thread is ready", async () => {
  const root = createWorkerProcessTransport({ pid: 1, job: 1, capacity: 3 });
  const owner = createOwnerCommits(root, { thread: true });
  // The owner thread answers an echo only after its service started and signalled READY.
  await owner.settle();
  expect(() => owner.channel(root)).toThrow();
  // A start nobody awaits opens nothing, however long it has been done.
  void owner.ready();
  await owner.settle();
  expect(() => owner.channel(root)).toThrow();
  const channel = await owner.ready();
  expect(channel(root).lane).toBeInstanceOf(SharedArrayBuffer);
  owner.dispose();
}, 90_000);

test("a lane registered after the watchdog faulted the harness wakes its directory at once", async () => {
  const watchdog = new Worker(new URL("./fixtures/owner-watchdog-worker.ts", import.meta.url), {
    type: "module",
  });
  const probe = new MessageChannel();
  // The verdict already faulted the harness and woke the directories it knew of.
  const fault = new SharedArrayBuffer(4);
  Atomics.store(new Int32Array(fault), 0, 1);
  const late = createWorkerProcessTransport({ pid: 1, job: 1, capacity: 3 });
  const wake = new Int32Array(late.directory, 4, 1);
  const before = Atomics.load(wake, 0);
  const watch: OwnerWatchMessage = {
    type: "watch",
    id: 1,
    deadline: 60_000,
    fault,
    progress: new SharedArrayBuffer(4 * (Object.keys(OWNER_PROGRESS).length + 1)),
    record: new SharedArrayBuffer(64),
    probe: probe.port1,
  };
  try {
    watchdog.postMessage(watch, [probe.port1]);
    const lane = allocateOwnerRequestArea().lane;
    const registration: OwnerWatchMessage = {
      type: "lane",
      id: 1,
      lane,
      directory: late.directory,
      label: "late image",
    };
    watchdog.postMessage(registration);
    const capped = Date.now() + SETTLE_MS;
    while (Atomics.load(wake, 0) === before && Date.now() < capped) await Bun.sleep(20);
    expect(Atomics.load(wake, 0)).not.toBe(before);
  } finally {
    watchdog.terminate();
    probe.port2.close();
  }
}, 30_000);

test("a request cancelled while the watchdog probes the owner is never acknowledged as answered", async () => {
  const watchdog = new Worker(new URL("./fixtures/owner-watchdog-worker.ts", import.meta.url), {
    type: "module",
  });
  const probe = new MessageChannel();
  const progress = new SharedArrayBuffer(4 * (Object.keys(OWNER_PROGRESS).length + 1));
  const cells = new Int32Array(progress);
  const area = allocateOwnerRequestArea();
  const buffer = area.lane;
  const state = new BigInt64Array(buffer, 0, 1);
  const id = new OwnerRequestLane(area, doorbell()).publish(body);
  const probed = Promise.withResolvers<void>();
  // The owner's side of the probe: the request is cancelled, never answered, then it replies.
  probe.port2.onmessage = () => {
    const pending = (BigInt(id) << 8n) | 1n;
    Atomics.compareExchange(state, 0, pending, (BigInt(id) << 8n) | 4n);
    Atomics.add(cells, OWNER_PROGRESS.PROBES, 1);
    probe.port2.postMessage("alive");
    probed.resolve();
  };
  const watch: OwnerWatchMessage = {
    type: "watch",
    id: 1,
    deadline: HANG_CAP,
    fault: new SharedArrayBuffer(4),
    progress,
    record: new SharedArrayBuffer(64),
    probe: probe.port1,
  };
  const registration: OwnerWatchMessage = {
    type: "lane",
    id: 1,
    lane: buffer,
    directory: createWorkerProcessTransport({ pid: 1, job: 1 }).directory,
    label: "cancelled image",
  };
  try {
    watchdog.postMessage(watch, [probe.port1]);
    watchdog.postMessage(registration);
    await probed.promise;
    // Two watchdog polls after the verdict lost to the cancellation: nothing was acknowledged.
    await Bun.sleep(2500);
    expect(Atomics.load(cells, OWNER_PROGRESS.SPARED)).toBe(0);
    expect(Atomics.load(state, 0)).toBe((BigInt(id) << 8n) | 4n);
  } finally {
    watchdog.terminate();
    probe.port2.close();
  }
}, 30_000);

test("racing writers publish one whole first error, visible whole from its first glimpse, and only its writer reports the win", async () => {
  const rounds = 500;
  const records = Array.from({ length: rounds }, () => new SharedArrayBuffer(4096));
  const arrivals = new SharedArrayBuffer(4 * rounds);
  // Different lengths and bytes, so an overwrite or a torn copy cannot pass for either.
  const texts = ["a".repeat(4000), "b".repeat(100)];
  const wins = texts.map(() => new SharedArrayBuffer(4 * rounds));
  // What a reader saw the moment each record's length appeared, while the writers ran: 1 for
  // a whole text, 2 for anything else.
  const glimpses = new SharedArrayBuffer(4 * rounds);
  const race = (message: object) => {
    const worker = new Worker(new URL("./fixtures/record-writer-worker.ts", import.meta.url), {
      type: "module",
    });
    const done = new Promise((resolve) => {
      worker.onmessage = resolve;
    });
    worker.postMessage(message);
    return { worker, done };
  };
  const threads = [race({ records, arrivals, texts, glimpses })].concat(
    texts.map((text, index) => race({ records, arrivals, won: wins[index], text })),
  );
  try {
    await Promise.all(threads.map((thread) => thread.done));
  } finally {
    for (const thread of threads) thread.worker.terminate();
  }
  expect(Array.from(new Int32Array(glimpses)).filter((glimpse) => glimpse !== 1)).toEqual([]);
  const won = wins.map((cells) => new Int32Array(cells));
  const wrong = records.flatMap((record, round) => {
    const winners = won.flatMap((cells, index) => (cells[round] ? [index] : []));
    const text = readRecord(record);
    if (winners.length === 1 && text === texts[winners[0]!]) return [];
    return [
      `round ${round}: winners ${winners.join(",")}, record ${text?.slice(0, 8)}…(${text?.length})`,
    ];
  });
  expect(wrong).toEqual([]);
}, 60_000);

test("the watchdog's fault reaches every guest of the harness, in every directory", async () => {
  const first = createWorkerProcessTransport({ pid: 1, job: 1, capacity: 3 });
  const second = createWorkerProcessTransport({ pid: 1, job: 1, capacity: 3 });
  expect(second.directory).not.toBe(first.directory);
  const { owner, channel: open } = await started(first, { thread: true, hangCap: HANG_CAP });
  // Both requests go to lanes the owner does not scan. Sample the second directory's wake word
  // before publishing, wait until the async guest has published its request and parked before
  // blocking the test thread, and attach its rejection handler immediately so a fault during the
  // wake wait never goes unhandled.
  const blocked = parentClient(first, open(first, { lost: true }));
  const parkedChannel = open(second, { lost: true });
  const parked = parentClient(second, parkedChannel);
  // The other directory's wake word: a guest parked there wakes only when it changes.
  const wake = new Int32Array(second.directory, 4, 1);
  const before = Atomics.load(wake, 0);
  let parkedSettled = false;
  const waiting = publishHostSpawn(parked, 1, fixtureSpawnRequest())
    .catch((error: ProcessError) => error.errno)
    .finally(() => {
      parkedSettled = true;
    });
  const publishCap = Date.now() + 10_000;
  while (requestOf(parkedChannel) === 0 && !parkedSettled && Date.now() < publishCap) {
    await Bun.sleep(1);
  }
  expect(requestOf(parkedChannel)).toBeGreaterThan(0);
  expect(() => spawnBlocking(blocked, 1, fixtureSpawnRequest())).toThrow();
  // The watchdog wakes the directories one after another; wait for this one, up to a hang cap.
  const capped = Date.now() + 10_000;
  while (Atomics.load(wake, 0) === before && Date.now() < capped) await Bun.sleep(20);
  expect(Atomics.load(wake, 0)).not.toBe(before);
  expect(await waiting).toBe(29);
  expect(() => owner.dispose()).toThrow("stayed PENDING");
}, 30_000);
