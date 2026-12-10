import { expect, test } from "bun:test";
import { SlotKind } from "../core/slot-kind.js";
import { SlotAccess } from "../vfs/kernel/index.js";
import { VfsOpcode } from "../vfs/transport/lane-layout.js";
import { describeSlot } from "../vfs/transport/slot-description.js";
import { EVENTTYPE_FD_READ } from "../core/wasi/constants.js";
import { RelayLaneOp, type PollResult, type RelayLaneOpName } from "./fixtures/relay-lane-ops.js";
import {
  blockedWindow,
  eventually,
  readText,
  TEST_CAP_MS,
  tryReadA,
  withRelayLanes,
  writeText,
  type ReadResult,
  type WriteResult,
} from "./fixtures/relay-lanes.js";

const WASI_EAGAIN = 6;
const WASI_EPIPE = 64;

test(
  "B reads and writes a pipe A created, in both directions",
  async () => {
    await withRelayLanes(async ({ a, b, pipe }) => {
      const ab = pipe();
      expect(writeText(a, ab.write, "ping")).toBe(0);
      expect(await b.run<ReadResult>(RelayLaneOp.READ, ab.read, { count: 16 })).toEqual({
        errno: 0,
        text: "ping",
      });

      const ba = pipe();
      expect(await b.run<WriteResult>(RelayLaneOp.WRITE, ba.write, { text: "pong" })).toEqual({
        errno: 0,
        written: 4,
      });
      expect(readText(a, ba.read, 16)).toEqual({ errno: 0, text: "pong" });

      // Poll readiness reaches the ring too: B's read end is readable once A writes.
      expect((await b.run<{ readable: boolean }>(RelayLaneOp.READINESS, ab.read)).readable).toBe(
        false,
      );
      expect(writeText(a, ab.write, "more")).toBe(0);
      expect((await b.run<{ readable: boolean }>(RelayLaneOp.READINESS, ab.read)).readable).toBe(
        true,
      );
    });
  },
  TEST_CAP_MS,
);

/** A blocking read of `fd` by B, or a `poll_oneoff` for it readable, and what it must return. */
type BlockedWait = readonly [op: RelayLaneOpName, expected: ReadResult | PollResult];
const BLOCKED_READ: BlockedWait = [RelayLaneOp.READ, { errno: 0, text: "wake" }];
const BLOCKED_POLL: BlockedWait = [RelayLaneOp.POLL, { errno: 0, events: [EVENTTYPE_FD_READ] }];

/**
 * B blocks on a pipe A installed, with no timeout, and only A's write ends the wait: no signal and
 * no job change notifies B. `ownWake`: the pipe's ring notifies a word of its own, as a pipe created
 * under another root does, rather than the process directory's word B waits on.
 */
async function expectBlockedWaitWakesOnWrite(
  ownWake: boolean,
  [op, expected]: BlockedWait,
): Promise<void> {
  await withRelayLanes(async ({ a, b, pipe }) => {
    const { read, write } = pipe({ ownWake });
    expect(describeSlot(a.fs.client, read).directoryWake).toBe(!ownWake);
    let answered = false;
    const reply = b.run(op, read, { count: 16 }).finally(() => {
      answered = true;
    });
    await blockedWindow();
    expect(answered).toBe(false);
    expect(writeText(a, write, "wake")).toBe(0);
    expect(await reply).toEqual(expected);
  });
}

test(
  "B's blocking read wakes when A writes, with no timed recheck to hide a lost wakeup",
  // B's wait on its directory's word has no timeout: a lost notify blocks it until the test's cap.
  () => expectBlockedWaitWakesOnWrite(false, BLOCKED_READ),
  TEST_CAP_MS,
);

test(
  "B's blocking read of a pipe whose ring notifies another word still wakes when A writes",
  () => expectBlockedWaitWakesOnWrite(true, BLOCKED_READ),
  TEST_CAP_MS,
);

test(
  "B's poll with no timeout wakes when A writes, with no timed recheck to hide a lost wakeup",
  () => expectBlockedWaitWakesOnWrite(false, BLOCKED_POLL),
  TEST_CAP_MS,
);

test(
  "B's poll with no timeout of a pipe whose ring notifies another word still wakes when A writes",
  () => expectBlockedWaitWakesOnWrite(true, BLOCKED_POLL),
  TEST_CAP_MS,
);

test(
  "B's last close of A's write end gives A EOF, and of A's read end gives A EPIPE",
  async () => {
    await withRelayLanes(async ({ a, b, pipe }) => {
      const first = pipe();
      expect(writeText(a, first.write, "tail")).toBe(0);
      expect((await b.run<{ errno: number }>(RelayLaneOp.CLOSE, first.write)).errno).toBe(0);
      expect(readText(a, first.read, 16)).toEqual({ errno: 0, text: "tail" });
      await eventually(() => tryReadA(a, first.read), 0);

      const second = pipe();
      expect((await b.run<{ errno: number }>(RelayLaneOp.CLOSE, second.read)).errno).toBe(0);
      await eventually(() => writeText(a, second.write, "x"), WASI_EPIPE);
    });
  },
  TEST_CAP_MS,
);

test(
  "a close that is not the process's last keeps the end open until the last one",
  async () => {
    await withRelayLanes(async ({ a, b, pipe }) => {
      const { read, write } = pipe();
      const { fd: copy } = await b.run<{ fd: number }>(RelayLaneOp.DUP, write);
      // A's close leaves B's copy: no EOF yet.
      expect(a.call("fd_close", write)).toBe(0);
      expect(tryReadA(a, read)).toBe(-WASI_EAGAIN);
      expect((await b.run<WriteResult>(RelayLaneOp.WRITE, copy, { text: "via B" })).errno).toBe(0);
      expect(readText(a, read, 16)).toEqual({ errno: 0, text: "via B" });
      // B's close of the last copy retires the write end.
      expect((await b.run<{ errno: number }>(RelayLaneOp.CLOSE, copy)).errno).toBe(0);
      await eventually(() => tryReadA(a, read), 0);
    });
  },
  TEST_CAP_MS,
);

test(
  "T-I8: B's last close replies while A pins the slot, and the end retires after A unpins",
  async () => {
    await withRelayLanes(async ({ a, b, pipe }) => {
      const { read, write } = pipe();
      const slot = a.fs.client.readSlot(write)!;
      expect(
        a.fs.client.pinSlot(write, SlotKind.PIPE, SlotAccess.WRITE, slot.slotIncarnation),
      ).toBeDefined();
      expect((await b.run<{ errno: number }>(RelayLaneOp.CLOSE, write)).errno).toBe(0);
      expect(a.fs.client.readSlot(write)).toBeUndefined();
      await blockedWindow();
      expect(tryReadA(a, read)).toBe(-WASI_EAGAIN);
      a.fs.client.unpinSlot();
      await eventually(() => tryReadA(a, read), 0);
    });
  },
  TEST_CAP_MS,
);

test(
  "a lane alone with its pipe makes no request beyond install and close",
  async () => {
    await withRelayLanes(async ({ a, aRequests, pipe }) => {
      aRequests.length = 0;
      const { read, write } = pipe();
      expect(writeText(a, write, "solo")).toBe(0);
      expect(readText(a, read, 16)).toEqual({ errno: 0, text: "solo" });
      expect(a.call("fd_close", write)).toBe(0);
      // The single-lane close still retires the end at once: EOF with no kernel round trip.
      expect(tryReadA(a, read)).toBe(0);
      expect(a.call("fd_close", read)).toBe(0);
      expect(aRequests).toEqual([VfsOpcode.INSTALL_PIPE, VfsOpcode.CLOSE, VfsOpcode.CLOSE]);
    });
  },
  TEST_CAP_MS,
);

test(
  "the kernel maps a pipe only while it relays or releases one of its ends",
  async () => {
    await withRelayLanes(async ({ sharedFs, a, b, pipe }) => {
      // A lane alone never makes the kernel map its pipe.
      const solo = pipe();
      expect(writeText(a, solo.write, "solo")).toBe(0);
      expect(a.call("fd_close", solo.write)).toBe(0);
      expect(a.call("fd_close", solo.read)).toBe(0);
      expect(sharedFs.kernelPipeCount).toBe(0);

      // B's transfer maps the pipe; A's own last closes of both ends unmap it.
      const relayed = pipe();
      expect(writeText(a, relayed.write, "hop")).toBe(0);
      expect(await b.run<ReadResult>(RelayLaneOp.READ, relayed.read, { count: 16 })).toEqual({
        errno: 0,
        text: "hop",
      });
      expect(sharedFs.kernelPipeCount).toBe(1);
      expect(a.call("fd_close", relayed.read)).toBe(0);
      expect(a.call("fd_close", relayed.write)).toBe(0);
      await eventually(() => sharedFs.kernelPipeCount, 0);

      // B's last close maps the pipe to release A's reference, then unmaps it.
      const retired = pipe();
      expect((await b.run<{ errno: number }>(RelayLaneOp.CLOSE, retired.write)).errno).toBe(0);
      await eventually(() => tryReadA(a, retired.read), 0);
      await eventually(() => sharedFs.kernelPipeCount, 0);
    });
  },
  TEST_CAP_MS,
);

test(
  "a stopped kernel returns every pipe it still mapped to the page",
  async () => {
    await withRelayLanes(async ({ sharedFs, a, b, unmapped, pipe }) => {
      const { read, write, controller } = pipe();
      expect(writeText(a, write, "kept")).toBe(0);
      expect(await b.run<ReadResult>(RelayLaneOp.READ, read, { count: 16 })).toEqual({
        errno: 0,
        text: "kept",
      });
      expect(sharedFs.kernelPipeCount).toBe(1);
      await sharedFs.dispose();
      expect(sharedFs.kernelPipeCount).toBe(0);
      expect(unmapped).toEqual([controller.sharedHandle().id]);
    });
  },
  TEST_CAP_MS,
);
