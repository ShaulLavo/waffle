import { expect, test } from "bun:test";
import { CURSOR_CELL_BYTES } from "../core/virtual-cursor.js";
import { Errno } from "../vfs/errno.js";
import { EndpointIoOp } from "../vfs/transport/lane-layout.js";
import { KernelCursors } from "../vfs/worker/kernel-cursors.js";
import { PageRequests } from "../vfs/worker/page-request.js";
import { CursorEventType, type KernelWorkerNotification } from "../vfs/worker/protocol.js";

// The fs kernel maps a synthetic file's cursor from the page on a relayed lane's first operation.
// A last close that races that operation must leave nothing waiting on the page.

const HANG = Symbol("hang");
/** Generous: it only turns a hang into a failure. */
const HANG_CAP_MS = 5_000;
const LENGTH = 16;
/** The fs context that installed each description here. */
const INSTALLER = 41;

function settled<T>(promise: Promise<T>): Promise<T | typeof HANG | unknown> {
  return Promise.race([
    promise.catch((error: unknown) => error),
    new Promise<typeof HANG>((resolve) => setTimeout(() => resolve(HANG), HANG_CAP_MS)),
  ]);
}

interface Harness {
  readonly cursors: KernelCursors;
  readonly page: PageRequests;
  readonly events: KernelWorkerNotification[];
  /** The page's answer to each cursor request, by id. */
  readonly cells: Map<string, SharedArrayBuffer>;
}

/** A kernel's cursors and the page they ask, which answers after each request unless `silent`. */
function harness(silent = false): Harness {
  const events: KernelWorkerNotification[] = [];
  const cells = new Map<string, SharedArrayBuffer>();
  const emit = (event: KernelWorkerNotification) => {
    events.push(event);
    if (silent || event.type !== CursorEventType.REQUEST) return;
    const { request, cursor } = event;
    queueMicrotask(() => page.answered(request, cells.get(cursor)));
  };
  const page = new PageRequests(() => emit);
  const cursors = new KernelCursors(() => emit, page);
  return { cursors, page, events, cells };
}

function target(cursor: string, descriptionId: bigint, open: () => boolean) {
  return { cursor, installer: INSTALLER, length: LENGTH, descriptionId, open };
}

test("a last close while the relay first loads fails the operation and asks the page nothing", async () => {
  const { cursors, events } = harness();
  let open = true;
  // The operation awaits the relay's first load; the description's last close lands meanwhile.
  const read = cursors.server().then((relay) =>
    relay.serve(
      target("c", 1n, () => open),
      EndpointIoOp.READ,
      new Uint8Array(),
      4n,
    ),
  );
  open = false;
  cursors.ended(1n, "c");
  const outcome = await settled(read);
  expect(outcome).not.toBe(HANG);
  expect((outcome as { errno?: number }).errno).toBe(Errno.EBADF);
  expect(events.map((event) => event.type)).toEqual([CursorEventType.RELEASED]);
});

test("a close while the cursor is mapped fails the operation, and the relay forgets the mapping", async () => {
  const { cursors, events, cells } = harness();
  cells.set("c", new SharedArrayBuffer(CURSOR_CELL_BYTES));
  let open = true;
  const relay = await cursors.server();
  const read = relay.serve(
    target("c", 2n, () => open),
    EndpointIoOp.READ,
    new Uint8Array(),
    4n,
  );
  // The request went out while the description was open; the close comes before its answer.
  expect(events.map((event) => event.type)).toEqual([CursorEventType.REQUEST]);
  open = false;
  cursors.ended(2n, "c");
  const outcome = await settled(read);
  expect((outcome as { errno?: number }).errno).toBe(Errno.EBADF);
  expect(relay.mapped).toBe(0);
});

test("an open description's operations run on the mapped cell", async () => {
  const { cursors, cells } = harness();
  const cell = new SharedArrayBuffer(CURSOR_CELL_BYTES);
  cells.set("c", cell);
  const relay = await cursors.server();
  const file = target("c", 3n, () => true);
  expect(await relay.serve(file, EndpointIoOp.READ, new Uint8Array(), 4n)).toEqual({
    res: 0n,
    replyBytes: 0,
  });
  expect(new BigInt64Array(cell)[0]).toBe(4n);
});

test("the request names the context that installed the description", async () => {
  const { cursors, events, cells } = harness();
  cells.set("c", new SharedArrayBuffer(CURSOR_CELL_BYTES));
  const relay = await cursors.server();
  await relay.serve(
    target("c", 4n, () => true),
    EndpointIoOp.TELL,
    new Uint8Array(),
    0n,
  );
  const request = events.find((event) => event.type === CursorEventType.REQUEST);
  expect(request).toMatchObject({ cursor: "c", installer: INSTALLER });
});

test("a cell the page cannot serve for an open description fails each operation EIO", async () => {
  const { cursors, events } = harness();
  const relay = await cursors.server();
  const file = target("lost", 5n, () => true);
  for (const op of [EndpointIoOp.READ, EndpointIoOp.TELL]) {
    const outcome = await settled(relay.serve(file, op, new Uint8Array(), 4n));
    expect((outcome as { errno?: number }).errno).toBe(Errno.EIO);
  }
  // The page's answer stands for the description: it is asked once.
  expect(events.filter((event) => event.type === CursorEventType.REQUEST)).toHaveLength(1);
});

test("a request the page has not answered when the kernel stops ends, and later ones ask nothing", async () => {
  const { cursors, page, events } = harness(true);
  const relay = await cursors.server();
  const read = relay.serve(
    target("c", 6n, () => true),
    EndpointIoOp.READ,
    new Uint8Array(),
    4n,
  );
  expect(events.map((event) => event.type)).toEqual([CursorEventType.REQUEST]);
  page.stop();
  const outcome = await settled(read);
  expect(outcome).not.toBe(HANG);
  expect((outcome as { errno?: number }).errno).toBe(Errno.EIO);
  // A stopped kernel's requests resolve at once, without reaching the page.
  const late = await settled(
    relay.serve(
      target("d", 7n, () => true),
      EndpointIoOp.TELL,
      new Uint8Array(),
      0n,
    ),
  );
  expect((late as { errno?: number }).errno).toBe(Errno.EIO);
  expect(events).toHaveLength(1);
});
