import { afterEach, expect, test } from "bun:test";
import { ServedCursors } from "../browser/process-broker/served-cursors.js";
import { AttachmentJoins } from "../browser/process-broker/spawn-attachments.js";
import { OwnerAttachmentPort, type AttachmentPortMessage } from "../proc/owner/attachment.js";
import { eventually } from "./fixtures/relay-lanes.js";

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
  const id = guest.postCursor(posted);
  const other = guest.postCursor(cell());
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
  guest.postCursor(cell());
  channel.port2.postMessage({ type: "pipe", handle: {} } satisfies AttachmentPortMessage);
  await eventually(() => noticed, true);
  expect(cursors.size).toBe(0);
});
