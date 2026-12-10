import { afterEach, expect, test } from "bun:test";
import { OpenAccess } from "../core/open-access.js";
import { PipeDirection } from "../core/slot-kind.js";
import { KERNEL_FIFO_HOLDER_PID } from "../proc/identity.js";
import { PipeController, PipePublicationRegistry } from "../proc/pipes.js";
import { SharedPipe } from "../proc/pipe/shared-pipe.js";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import {
  FifoTable,
  type FifoAccess,
  type FifoEnd,
  type FifoPipe,
  type FifoPipes,
  type FifoReservation,
} from "../vfs/kernel/fifo.js";
import { fifoPipe, pipeReservation } from "../vfs/worker/pipe-ring-relay.js";
import type { VfsOpenFile } from "../vfs/ofd.js";

// The kernel's FIFO nodes against real pipes, with a page that makes them on request: the open
// rules, cancellation, and the one release that returns a pipe once no end holds it.
const HANG_CAP_MS = 5_000;

/** The page side: it makes each pipe under one holder row and disposes it once it is let go. */
class Page implements FifoPipes {
  readonly registry = new PipePublicationRegistry();
  readonly pipes = new Map<bigint, { controller: PipeController; shared: SharedPipe }>();
  readonly endedUsers: bigint[] = [];
  readonly faults: unknown[] = [];
  created = 0;
  /** Reservations released, once each release finished. */
  released = 0;
  /** Holds each `CREATE` until it settles. */
  gate: Promise<void> | undefined;
  /** Holds each write-side reservation until it settles. */
  writerReserveGate: Promise<void> | undefined;
  failRelease = false;

  constructor() {
    this.registry.registerProcess(KERNEL_FIFO_HOLDER_PID);
  }

  async create(_opener: number, user: bigint): Promise<FifoPipe | undefined> {
    await this.gate;
    this.created++;
    const controller = new PipeController({ registry: this.registry, reopenable: true });
    const shared = new SharedPipe(controller.sharedHandle());
    this.pipes.set(user, { controller, shared });
    const pipe = fifoPipe(shared);
    return {
      get closed() {
        return pipe.closed;
      },
      present: (direction) => pipe.present(direction),
      release: (reservation) => pipe.release(reservation),
      reserve: async (direction, signal) => {
        if (direction === PipeDirection.WRITE) await this.writerReserveGate;
        return pipe.reserve(direction, signal);
      },
    };
  }

  async releaseHeld(
    user: bigint,
    reservation: FifoReservation,
    unpinned: Promise<void>,
  ): Promise<void> {
    const pipe = this.pipes.get(user);
    if (!pipe || this.failRelease) throw new Error(`pipe ${reservation.ring.pipeId} is not mapped`);
    await unpinned;
    pipe.shared.release(pipeReservation(reservation));
    this.released++;
  }

  ended(user: bigint): void {
    this.endedUsers.push(user);
    this.pipes.get(user)?.controller.dispose();
    this.pipes.delete(user);
  }

  fault(error: unknown): void {
    this.faults.push(error);
  }

  dispose(): void {
    for (const { controller } of this.pipes.values()) controller.dispose();
  }
}

const pages: Page[] = [];
afterEach(() => {
  for (const page of pages.splice(0)) page.dispose();
});

function fifo() {
  const page = new Page();
  pages.push(page);
  let nextUser = 1n;
  const table = new FifoTable(
    () => page,
    () => nextUser++,
  );
  let closed = 0;
  let heldClose: Promise<void> | undefined;
  // Each open hands the table its own reference to the FIFO's inode.
  const inode = () =>
    ({
      mountId: 1,
      inode: 7n,
      close: () => {
        closed++;
        const held = heldClose;
        heldClose = undefined;
        return held ?? Promise.resolve();
      },
    }) as unknown as VfsOpenFile;
  const open = (access: FifoAccess, nonBlock = false, signal = new AbortController().signal) =>
    table.open(inode(), { access, nonBlock, opener: 1, signal });
  /** The next inode close waits for `until`, as a real close waits on its mount. */
  const holdNextClose = (until: Promise<void>) => (heldClose = until);
  return { page, table, open, closed: () => closed, holdNextClose };
}

async function settled<T>(promise: Promise<T>): Promise<"pending" | T> {
  return Promise.race([promise, new Promise<"pending">((r) => setTimeout(() => r("pending"), 20))]);
}

/** `promise`, or a rejection once the hang cap passes. */
function within<T>(promise: Promise<T>, what: string): Promise<T> {
  const cap = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error(`${what} within ${HANG_CAP_MS} ms`)), HANG_CAP_MS),
  );
  return Promise.race([promise, cap]);
}

async function eventually(probe: () => boolean): Promise<void> {
  const deadline = Date.now() + HANG_CAP_MS;
  while (!probe() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 2));
  expect(probe()).toBe(true);
}

function errnoOf(error: unknown): number | undefined {
  return error instanceof VfsErrnoError ? error.errno : undefined;
}

const close = (end: FifoEnd) => end.release(Promise.resolve());

test("a blocking reader parks until a writer arrives, and the last close returns the pipe", async () => {
  const { page, table, open, closed } = fifo();
  const reader = open(OpenAccess.READ);
  expect(await settled(reader)).toBe("pending");
  const writer = await open(OpenAccess.WRITE);
  const committed = await reader;
  expect(committed.ring(PipeDirection.READ)).toBeDefined();
  expect(committed.ring(PipeDirection.WRITE)).toBeUndefined();
  expect(writer.ring(PipeDirection.WRITE)).toBeDefined();
  expect(page.created).toBe(1);
  close(writer);
  close(committed);
  await eventually(() => page.endedUsers.length === 1 && table.size === 0);
  // The node kept one inode reference and closed the duplicate at once.
  expect(closed()).toBe(2);
});

test("a cancelled parked reader gets EINTR and the node lets the pipe go", async () => {
  const { page, table, open } = fifo();
  const cancel = new AbortController();
  const reader = open(OpenAccess.READ, false, cancel.signal).catch(errnoOf);
  expect(await settled(reader)).toBe("pending");
  cancel.abort();
  expect(await reader).toBe(Errno.EINTR);
  await eventually(() => page.endedUsers.length === 1 && table.size === 0);
  expect(page.faults).toEqual([]);
});

test("an opener cancelled during CREATE returns at once, and the pipe it started is let go", async () => {
  const { page, table, open } = fifo();
  let release!: () => void;
  page.gate = new Promise((resolve) => (release = resolve));
  const cancel = new AbortController();
  const reader = open(OpenAccess.READ, false, cancel.signal).catch(errnoOf);
  cancel.abort();
  expect(await reader).toBe(Errno.EINTR);
  expect(table.size).toBe(1);
  release();
  await eventually(() => page.endedUsers.length === 1 && table.size === 0);
  expect(page.created).toBe(1);
  // The next open makes a fresh pipe.
  page.gate = undefined;
  const both = await open(OpenAccess.READWRITE);
  expect(page.created).toBe(2);
  close(both);
  await eventually(() => page.endedUsers.length === 2);
});

test("a nonblocking writer with no reader fails ENXIO before any CREATE", async () => {
  const { page, table, open } = fifo();
  expect(await open(OpenAccess.WRITE, true).catch(errnoOf)).toBe(Errno.ENXIO);
  expect(page.created).toBe(0);
  await eventually(() => table.size === 0);
});

test("a nonblocking reader commits alone and hides its hangup until a writer arrives", async () => {
  const { open } = fifo();
  const reader = await open(OpenAccess.READ, true);
  expect(reader.hidesHangup()).toBe(true);
  const writer = await open(OpenAccess.WRITE, true);
  expect(reader.hidesHangup()).toBe(false);
  close(writer);
  close(reader);
});

test("O_RDWR never parks and releases readers and writers parked on either side", async () => {
  const { page, open } = fifo();
  const reader = open(OpenAccess.READ);
  expect(await settled(reader)).toBe("pending");
  const both = await open(OpenAccess.READWRITE);
  expect(both.ring(PipeDirection.READ)).toBeDefined();
  expect(both.ring(PipeDirection.WRITE)).toBeDefined();
  const parkedReader = await reader;
  const writer = await open(OpenAccess.WRITE);
  for (const end of [both, parkedReader, writer]) close(end);
  await eventually(() => page.endedUsers.length === 1);
});

test("a peer that opens and closes again still releases a parked opener", async () => {
  const { open } = fifo();
  const writer = open(OpenAccess.WRITE);
  expect(await settled(writer)).toBe("pending");
  const reader = await open(OpenAccess.READ, true);
  close(reader);
  const committed = await writer;
  close(committed);
});

test("after every end closes, the next open gets a fresh pipe", async () => {
  const { page, open } = fifo();
  close(await open(OpenAccess.READWRITE));
  await eventually(() => page.endedUsers.length === 1);
  close(await open(OpenAccess.READWRITE));
  expect(page.created).toBe(2);
  await eventually(() => page.endedUsers.length === 2);
});

test("a release the page cannot make ends the mapping once and reports one fault", async () => {
  const { page, table, open } = fifo();
  const both = await open(OpenAccess.READWRITE);
  page.failRelease = true;
  close(both);
  close(both);
  await eventually(() => page.endedUsers.length === 1 && table.size === 0);
  expect(page.faults).toHaveLength(1);
});

test("ends that close after a failed release report no further fault", async () => {
  const { page, table, open } = fifo();
  const reader = open(OpenAccess.READ);
  const writer = await open(OpenAccess.WRITE);
  const both = await open(OpenAccess.READWRITE);
  const parked = await reader;
  page.failRelease = true;
  for (const end of [writer, parked, both]) close(end);
  await eventually(() => page.endedUsers.length === 1 && table.size === 0);
  expect(page.faults).toHaveLength(1);
});

test("an opener that joins while the last end's release finishes meets the next writer", async () => {
  const { page, table, open, holdNextClose } = fifo();
  const both = await open(OpenAccess.READWRITE);
  const unpinned = Promise.withResolvers<void>();
  both.release(unpinned.promise);
  // The next reader's own inode reference closes only after the release has finished.
  const duplicate = Promise.withResolvers<void>();
  holdNextClose(duplicate.promise);
  const reader = open(OpenAccess.READ);
  unpinned.resolve();
  // Both of O_RDWR's reservations are released, and the release has settled the node.
  await eventually(() => page.released === 2);
  duplicate.resolve();
  const writer = open(OpenAccess.WRITE);
  const [read, write] = await within(Promise.all([reader, writer]), "the reader and writer met");
  expect(table.size).toBe(1);
  close(read);
  close(write);
  await eventually(() => table.size === 0 && page.pipes.size === 0);
});

test("a nonblocking writer whose reader leaves while it reserves fails ENXIO and never parks", async () => {
  const { page, table, open } = fifo();
  const reader = await open(OpenAccess.READ, true);
  const reserving = Promise.withResolvers<void>();
  page.writerReserveGate = reserving.promise;
  // A reader is there, so the writer passes the first check and waits in its reservation.
  const writer = open(OpenAccess.WRITE, true).catch(errnoOf);
  close(reader);
  await eventually(() => page.endedUsers.length === 1);
  reserving.resolve();
  expect(await within(writer, "the writer settled")).toBe(Errno.ENXIO);
  await eventually(() => table.size === 0);
});
