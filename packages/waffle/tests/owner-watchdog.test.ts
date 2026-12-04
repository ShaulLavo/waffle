import { expect, test } from "bun:test";
import { DescriptorTable } from "../core/descriptors.ts";
import { allocateOwnerLane, OwnerLaneView, OwnerRequestLane } from "../proc/owner/lane.ts";
import { ProcessError } from "../proc/types.ts";
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  type WorkerProcessOwner,
  type WorkerProcessTransport,
} from "../proc/worker-client.ts";
import { fixtureSpawnRequest } from "./fixtures/spawn-request.ts";
import { createOwnerCommits } from "./owner-harness.js";
import { watchdogRunning } from "./owner-watch.js";

/** Short enough to keep the test quick; the watchdog polls each second. */
const HANG_CAP = 300;

const codec = {
  export(): never {
    throw new Error("unused");
  },
  import(): never {
    throw new Error("unused");
  },
  discard() {},
};

function parentClient(root: WorkerProcessTransport, processOwner: WorkerProcessOwner) {
  return new WorkerProcessClient({
    transport: root,
    descriptors: new DescriptorTable(),
    codec,
    postMessage() {},
    processOwner,
  });
}

test("a blocking spawn the owner never receives fails with the watchdog's record", () => {
  const root = createWorkerProcessTransport({ pid: 1, job: 1, capacity: 3 });
  const owner = createOwnerCommits(root, { thread: true, hangCap: HANG_CAP });
  const channel = owner.channel(root);
  // The request goes to a port nobody reads, as if the owner never received it.
  const lost = new MessageChannel();
  const parent = parentClient(root, { ...channel, port: lost.port1 });
  let failure: unknown;
  try {
    parent.spawn(1, fixtureSpawnRequest());
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(ProcessError);
  expect((failure as ProcessError).errno).toBe(29);
  const record = owner.hang();
  expect(record).toContain("stayed PENDING");
  expect(record).toContain("images registered: 1;");
  expect(record).toContain("delivered to its image ports: 0;");
  expect(record).toContain("uncaught owner errors: 0;");
  expect(record).toContain("answered a probe within 5 s: yes");
  expect(() => owner.dispose()).toThrow(record!);
  lost.port1.close();
  lost.port2.close();
}, 30_000);

test("the watchdog leaves an answered spawn alone after the cap passes", async () => {
  const root = createWorkerProcessTransport({ pid: 1, job: 1, capacity: 3 });
  const owner = createOwnerCommits(root, { thread: true, hangCap: HANG_CAP });
  const parent = parentClient(root, owner.channel(root));
  const pid = parent.spawn(1, fixtureSpawnRequest());
  expect(pid).toBeGreaterThan(0);
  // Two watchdog polls past the cap: a finished lane never counts as a hang.
  await Bun.sleep(HANG_CAP + 2500);
  expect(owner.hang()).toBeUndefined();
  owner.dispose();
}, 30_000);

test("a spawn the owner finishes while the watchdog probes it is never faulted", async () => {
  const root = createWorkerProcessTransport({ pid: 1, job: 1, capacity: 3 });
  // The owner holds the claimed spawn until the watchdog probes, then finishes it before it
  // answers: the watchdog decides after the guest already read the child's pid.
  const owner = createOwnerCommits(root, {
    thread: true,
    hangCap: HANG_CAP,
    holdUntilProbe: true,
  });
  const parent = parentClient(root, owner.channel(root));
  const pid = parent.spawn(1, fixtureSpawnRequest());
  expect(pid).toBeGreaterThan(0);
  // Two watchdog polls past its verdict: it must not have recorded a hang or faulted.
  await Bun.sleep(HANG_CAP + 2500);
  expect(owner.hang()).toBeUndefined();
  expect(Atomics.load(new Int32Array(owner.fault), 0)).toBe(0);
  owner.dispose();
}, 30_000);

test("an error that escapes the owner thread fails the harness's teardown with it", () => {
  const root = createWorkerProcessTransport({ pid: 1, job: 1, capacity: 3 });
  const identity = root.identity;
  // The owner reads a malformed identity buffer; the guest's own transport stays valid.
  root.identity = new SharedArrayBuffer(4);
  const owner = createOwnerCommits(root, { thread: true });
  root.identity = identity;
  const parent = parentClient(root, owner.channel(root));
  let failure: unknown;
  try {
    parent.spawn(1, fixtureSpawnRequest());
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
  const buffer = allocateOwnerLane((length) => new SharedArrayBuffer(length));
  const guest = new OwnerRequestLane(buffer);
  const owner = new OwnerLaneView(buffer);
  const answered = guest.publish();
  expect(owner.claim(answered)).toBe(true);
  owner.complete(answered, 42);
  expect(guest.result(answered)).toBe(42);

  const id = guest.publish();
  expect(owner.claim(id)).toBe(true);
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

test("an owner service that fails to load fails the first channel with its error", () => {
  const root = createWorkerProcessTransport({ pid: 1, job: 1, capacity: 3 });
  const owner = createOwnerCommits(root, { thread: true, ownerModule: failing });
  // Before any guest could block on the owner: the start failure, not a hang.
  expect(() => owner.channel(root)).toThrow("named owner start failure");
  expect(() => owner.dispose()).toThrow("named owner start failure");
}, 30_000);

test("an owner Worker that fails before its watch setup rejects its start with the error", async () => {
  const root = createWorkerProcessTransport({ pid: 1, job: 1, capacity: 3 });
  // A short cap: without the Worker's error, the start would only time out.
  const owner = createOwnerCommits(root, { thread: true, ownerWorker: failing, hangCap: 2000 });
  await expect(owner.ready()).rejects.toThrow("named owner start failure");
  expect(() => owner.channel(root)).toThrow("named owner start failure");
  expect(() => owner.dispose()).toThrow("named owner start failure");
}, 30_000);

test("the watchdog's fault reaches every guest of the harness, in every directory", async () => {
  const first = createWorkerProcessTransport({ pid: 1, job: 1, capacity: 3 });
  const second = createWorkerProcessTransport({ pid: 1, job: 1, capacity: 3 });
  expect(second.directory).not.toBe(first.directory);
  const owner = createOwnerCommits(first, { thread: true, hangCap: HANG_CAP });
  // Both requests go to ports nobody reads. The blocked guest's lane is registered first, so
  // the watchdog's verdict names it; the parked async guest lives in the other directory.
  const blockedChannel = owner.channel(first);
  const parkedChannel = owner.channel(second);
  const lost = new MessageChannel();
  const blocked = parentClient(first, { ...blockedChannel, port: lost.port1 });
  const parked = parentClient(second, { ...parkedChannel, port: lost.port2 });
  const waiting = parked.spawnAsync(1, fixtureSpawnRequest());
  // The other directory's wake word: a guest parked there wakes only when it changes.
  const wake = new Int32Array(second.directory, 4, 1);
  const before = Atomics.load(wake, 0);
  expect(() => blocked.spawn(1, fixtureSpawnRequest())).toThrow();
  // The watchdog wakes the directories one after another; wait for this one, up to a hang cap.
  const capped = Date.now() + 10_000;
  while (Atomics.load(wake, 0) === before && Date.now() < capped) await Bun.sleep(20);
  expect(Atomics.load(wake, 0)).not.toBe(before);
  expect(await waiting.catch((error: ProcessError) => error.errno)).toBe(29);
  expect(() => owner.dispose()).toThrow("stayed PENDING");
  lost.port1.close();
  lost.port2.close();
}, 30_000);
