import { afterEach, expect, test } from "bun:test";
import { ServedCursors } from "../browser/process-broker/served-cursors.js";
import { AttachmentJoins } from "../browser/process-broker/spawn-attachments.js";
import { OwnerAttachmentPort, type AttachmentPortMessage } from "../proc/owner/attachment.js";
import { eventually } from "./fixtures/relay-lanes.js";

const HANG = Symbol("hang");
/** Generous: it only turns a hang into a failure. */
const HANG_CAP_MS = 5_000;

function settled<T>(promise: Promise<T>): Promise<T | typeof HANG> {
  return Promise.race([
    promise,
    new Promise<typeof HANG>((r) => setTimeout(() => r(HANG), HANG_CAP_MS)),
  ]);
}

// The page keeps the synthetic-file offset cells guests post on their images' attachment ports,
// and serves them to the fs kernel by id until the kernel says their descriptions are gone.

const ROOT = 1;
const OTHER_ROOT = 2;
const cell = () => new SharedArrayBuffer(8);

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

test("a posted cell is served by its id, and the first post of an id wins", async () => {
  const cursors = new ServedCursors();
  const first = cell();
  cursors.post(ROOT, "a", first);
  cursors.post(OTHER_ROOT, "a", cell());
  expect(await cursors.cursor("a")).toBe(first);
  expect(cursors.size).toBe(1);
});

test("the page refuses a post that is not one offset cell", () => {
  const cursors = new ServedCursors();
  cursors.post(ROOT, "plain", new ArrayBuffer(8));
  cursors.post(ROOT, "wide", new SharedArrayBuffer(16));
  cursors.post(ROOT, 7, cell());
  expect(cursors.size).toBe(0);
});

test("a request before the post waits for it, and a release answers a waiting request", async () => {
  const cursors = new ServedCursors();
  const posted = cell();
  const early = cursors.cursor("late");
  cursors.post(ROOT, "late", posted);
  expect(await early).toBe(posted);

  const never = cursors.cursor("gone");
  cursors.released("gone");
  expect(await never).toBeUndefined();
  cursors.released("late");
  expect(cursors.size).toBe(0);
});

test("a root's retirement drops only the cells its guests posted", async () => {
  const cursors = new ServedCursors();
  const kept = cell();
  cursors.post(ROOT, "mine", cell());
  cursors.post(OTHER_ROOT, "theirs", kept);
  cursors.rootRetired(ROOT);
  expect(cursors.size).toBe(1);
  expect(await cursors.cursor("theirs")).toBe(kept);
});

test("a guest's cursor post on its attachment port reaches the page under the image's root", async () => {
  const cursors = new ServedCursors();
  let rootLive = true;
  let noticed = false;
  const joins = new AttachmentJoins({
    attachPipe: () => "accepted",
    rootLive: () => rootLive,
    postCursor: (rootPid, cursorId, posted) => cursors.post(rootPid, cursorId, posted),
    forward() {},
    announced: () => 0,
    attached: () => 0,
    published: () => 0,
    settlePorts() {},
    receivedPipe: () => {
      noticed = true;
    },
    report: (error) => {
      throw error;
    },
  });
  const channel = new MessageChannel();
  cleanups.push(() => {
    joins.releaseAll(new Error("test over"));
    channel.port2.close();
  });
  joins.open(7, ROOT, channel.port1);
  const guest = new OwnerAttachmentPort(
    { postMessage: (message: AttachmentPortMessage) => channel.port2.postMessage(message) },
    () => {},
  );
  const posted = cell();
  const id = guest.cursors.post(posted);
  const other = guest.cursors.post(cell());
  expect(id).not.toBe(other);
  // The page serves the same memory the guest's cell is.
  const served = await cursors.cursor(id);
  new BigInt64Array(posted)[0] = 42n;
  expect(new BigInt64Array(served!)[0]).toBe(42n);
  await eventually(() => cursors.size, 2);
  cursors.rootRetired(ROOT);
  expect(cursors.size).toBe(0);

  // Once the image's root is released, a post is not kept. The pipe notice after it orders the
  // check: the join handles the port's messages in order.
  rootLive = false;
  guest.cursors.post(cell());
  channel.port2.postMessage({ type: "pipe", handle: {} } satisfies AttachmentPortMessage);
  await eventually(() => noticed, true);
  expect(cursors.size).toBe(0);
});

test("a post that arrives after its description's release is dropped on arrival", async () => {
  const cursors = new ServedCursors();
  cursors.released("late");
  expect(cursors.releasedEarly).toBe(1);
  cursors.post(ROOT, "late", cell());
  expect(cursors.size).toBe(0);
  expect(cursors.releasedEarly).toBe(0);
});

test("a request for a cell its root retired with is answered by the description's release", async () => {
  const cursors = new ServedCursors();
  cursors.post(ROOT, "mine", cell());
  cursors.rootRetired(ROOT);
  expect(cursors.size).toBe(0);
  const late = cursors.cursor("mine");
  cursors.released("mine");
  expect(await settled(late)).toBeUndefined();
  // The id is remembered only until the next root retires.
  cursors.rootRetired(OTHER_ROOT);
  expect(cursors.releasedEarly).toBe(0);
});

test("a refused install's withdrawal drops its cell", () => {
  const cursors = new ServedCursors();
  cursors.post(ROOT, "refused", cell());
  cursors.withdrawn("refused");
  cursors.withdrawn(7);
  expect(cursors.size).toBe(0);
  expect(cursors.releasedEarly).toBe(0);
});

interface CountedJoin {
  readonly joins: AttachmentJoins;
  readonly guest: OwnerAttachmentPort;
  readonly forwarded: number[];
  readonly withdrawn: unknown[];
}

/** An image's join whose guest counts its notices on a lane, as an image's attachment port does. */
function countedJoin(cursors: ServedCursors): CountedJoin {
  let announced = 0;
  const forwarded: number[] = [];
  const withdrawn: unknown[] = [];
  const joins = new AttachmentJoins({
    attachPipe: () => "accepted",
    rootLive: () => true,
    postCursor: (rootPid, cursorId, posted) => cursors.post(rootPid, cursorId, posted),
    withdrawCursor: (cursorId) => {
      withdrawn.push(cursorId);
      cursors.withdrawn(cursorId);
    },
    forward: (_image, seq) => forwarded.push(seq),
    announced: () => announced,
    attached: () => 0,
    published: () => 0,
    settlePorts() {},
    report: (error) => {
      throw error;
    },
  });
  const channel = new MessageChannel();
  cleanups.push(() => {
    joins.releaseAll(new Error("test over"));
    channel.port2.close();
  });
  joins.open(KEY, ROOT, channel.port1);
  const guest = new OwnerAttachmentPort(
    { postMessage: (message: AttachmentPortMessage) => channel.port2.postMessage(message) },
    () => announced++,
  );
  return { joins, guest, forwarded, withdrawn };
}

const KEY = 7;
const DRAIN_CAP_MS = 5_000;

for (const step of ["stop", "exec"] as const) {
  test(`an image's ${step} waits for the cursor post it counted, so the post is not lost`, async () => {
    // Exec and stop both drain the image's counted notices before its Worker is terminated.
    const cursors = new ServedCursors();
    const { joins, guest, forwarded } = countedJoin(cursors);
    const posted = cell();
    const id = guest.cursors.post(posted);
    const drain = joins.drain(KEY, DRAIN_CAP_MS);
    expect(drain).toBeDefined();
    expect(await settled(drain!)).toBeUndefined();
    joins.terminated(KEY);
    const served = await settled(cursors.cursor(id));
    // The page serves the memory the guest's cell is.
    new BigInt64Array(posted)[0] = 9n;
    expect(new BigInt64Array(served as SharedArrayBuffer)[0]).toBe(9n);
    // The owner's pipe fence sees every counted notice dispatched.
    expect(forwarded).toEqual([1]);
  });
}

test("a refused install's withdrawal is counted and drained as its post was", async () => {
  const cursors = new ServedCursors();
  const { joins, guest, forwarded, withdrawn } = countedJoin(cursors);
  const id = guest.cursors.post(cell());
  guest.cursors.withdraw(id);
  const drain = joins.drain(KEY, DRAIN_CAP_MS);
  expect(drain).toBeDefined();
  await settled(drain!);
  expect(withdrawn).toEqual([id]);
  expect(forwarded).toEqual([1, 2]);
  expect(cursors.size).toBe(0);
});

test("a lane killed between its post and its install leaves nothing once its root retires", async () => {
  const cursors = new ServedCursors();
  const { joins, guest } = countedJoin(cursors);
  // The post went out; the lane was killed before it installed the slot, so the kernel never
  // learns the id and never releases it. A release of another description arrived early too.
  const id = guest.cursors.post(cell());
  cursors.released("early");
  const drain = joins.drain(KEY, DRAIN_CAP_MS);
  await settled(drain!);
  joins.terminated(KEY);
  expect(cursors.size).toBe(1);
  cursors.rootRetired(ROOT);
  expect(cursors.size).toBe(0);
  expect(cursors.releasedEarly).toBe(0);
  // Nothing of it is served again.
  const late = cursors.cursor(id);
  cursors.released(id);
  expect(await settled(late)).toBeUndefined();
});
