import { expect, test } from "bun:test";
import { ESRCH } from "../core/control/errno.js";
import { RelayLaneOp, type FdstatResult } from "./fixtures/relay-lane-ops.js";
import { blockedWindow, eventually, TEST_CAP_MS, type ReadResult } from "./fixtures/relay-lanes.js";
import { siblingLane } from "./fixtures/sibling-lane.js";
import { withTtyLanes, type TtyLanes } from "./fixtures/tty-lanes.js";

// A terminal's hold belongs to the process's epoch. The process's last slot of the endpoint decides
// when it goes: the lane that closes that slot releases it when it holds it, and otherwise the
// kernel hands it to the page, which hands it to the owner. Either way it goes exactly once, and a
// pty master's last close hangs up the slave.

/** Whether the pair in table slot `slot` hung up its slave: its master's last hold went. */
function slaveHungUp(lanes: TtyLanes, slot: number): boolean {
  return lanes.terminals.readSlot(slot).slave.hangup;
}

/** Wait until the kernel handed the page `count` terminal releases, and the owner took them. */
async function released(lanes: TtyLanes, count: number): Promise<void> {
  await eventually(() => lanes.releasedTerminals.length, count);
  await lanes.owner.settled();
}

test(
  "lane A, which holds the master, releases it itself on the process's last close",
  async () => {
    await withTtyLanes(async (lanes) => {
      const { a, b, openPty, owner, releasedTerminals } = lanes;
      const { master, slot } = openPty();
      expect(await b.run<FdstatResult>(RelayLaneOp.FDSTAT, master)).toMatchObject({ errno: 0 });
      expect(a.call("fd_close", master)).toBe(0);
      await owner.settled();
      expect(slaveHungUp(lanes, slot)).toBe(true);
      expect(releasedTerminals).toEqual([]);
      expect(owner.faults).toEqual([]);
    });
  },
  TEST_CAP_MS,
);

test(
  "lane B, which holds nothing, closes the process's last slot and the kernel hands the hold back",
  async () => {
    await withTtyLanes(async (lanes) => {
      const { b, identity, openPty, owner, releasedTerminals } = lanes;
      const { master, slot, masterId } = openPty();
      expect((await b.run<{ errno: number }>(RelayLaneOp.CLOSE, master)).errno).toBe(0);
      await released(lanes, 1);
      expect(releasedTerminals).toEqual([[masterId, identity.contextKey]]);
      expect(slaveHungUp(lanes, slot)).toBe(true);
      expect(owner.faults).toEqual([]);
    });
  },
  TEST_CAP_MS,
);

test(
  "a close that is not the process's last keeps the terminal held, in either lane",
  async () => {
    await withTtyLanes(async (lanes) => {
      const { a, b, openPty, owner, releasedTerminals } = lanes;
      const { master, slot } = openPty();
      const dup = await b.run<{ fd: number }>(RelayLaneOp.DUP, master);
      expect(a.call("fd_close", master)).toBe(0);
      await owner.settled();
      expect(slaveHungUp(lanes, slot)).toBe(false);
      expect(releasedTerminals).toEqual([]);
      expect((await b.run<{ errno: number }>(RelayLaneOp.CLOSE, dup.fd)).errno).toBe(0);
      await released(lanes, 1);
      expect(slaveHungUp(lanes, slot)).toBe(true);
      expect(owner.faults).toEqual([]);
    });
  },
  TEST_CAP_MS,
);

test(
  "a lane that closes last and goes before collecting its release leaves it to the kernel",
  async () => {
    await withTtyLanes(async (lanes) => {
      const { sharedFs, identity, openPty, owner } = lanes;
      const c = siblingLane(sharedFs, identity);
      try {
        // C installs the master, so the kernel's reply to C's last close asks C to release it.
        const { master, slot } = openPty(c.lane);
        await c.closeUncollected(master);
        expect(slaveHungUp(lanes, slot)).toBe(false);
        sharedFs.detachSibling(c.connection);
        await released(lanes, 1);
        expect(slaveHungUp(lanes, slot)).toBe(true);
        expect(owner.faults).toEqual([]);
      } finally {
        c.lane.dispose();
      }
    });
  },
  TEST_CAP_MS,
);

test(
  "a lane with no terminal transport closes the process's last slot, and the kernel releases it",
  async () => {
    await withTtyLanes(async (lanes) => {
      const { sharedFs, identity, openPty, owner } = lanes;
      // C has no owner terminal transport: the terminal is an unmappable slot to it.
      const c = siblingLane(sharedFs, identity);
      try {
        const { master, slot } = openPty();
        expect(c.lane.call("fd_close", master)).toBe(0);
        await released(lanes, 1);
        expect(slaveHungUp(lanes, slot)).toBe(true);
        expect(owner.faults).toEqual([]);
      } finally {
        c.lane.dispose();
      }
    });
  },
  TEST_CAP_MS,
);

test(
  "a release that reaches the owner after the epoch ended does nothing",
  async () => {
    await withTtyLanes(async (lanes) => {
      const { b, openPty, owner, holdReleases, endEpoch, terminals, sharedFs, identity } = lanes;
      const { master, slot } = openPty();
      const held = holdReleases();
      expect((await b.run<{ errno: number }>(RelayLaneOp.CLOSE, master)).errno).toBe(0);
      await eventually(() => lanes.releasedTerminals.length, 1);
      // The epoch's end releases every hold it kept, the master's with them.
      await endEpoch();
      expect(terminals.readSlot(slot).live).toBe(false);
      held.deliver();
      await owner.settled();
      expect(owner.faults).toEqual([]);
      await sharedFs.reapProcess(identity);
    });
  },
  TEST_CAP_MS,
);

test(
  "the process's exit while lane B waits on the terminal ends B's wait and keeps nothing",
  async () => {
    await withTtyLanes(async (lanes) => {
      const { b, openPty, owner, endEpoch, terminals, releasedTerminals, sharedFs, identity } =
        lanes;
      const { slave, slot } = openPty();
      let answered = false;
      const reading = b.run<ReadResult>(RelayLaneOp.READ, slave, { count: 32 }).finally(() => {
        answered = true;
      });
      await blockedWindow();
      expect(answered).toBe(false);
      await endEpoch();
      expect(await reading).toEqual({ errno: ESRCH, text: "" });
      expect(terminals.readSlot(slot).live).toBe(false);
      // The kernel retires the process's descriptors with the holds already gone: it hands the
      // page nothing.
      await sharedFs.reapProcess(identity);
      await owner.settled();
      expect(releasedTerminals).toEqual([]);
      expect(owner.faults).toEqual([]);
    });
  },
  TEST_CAP_MS,
);

test(
  "lane A's exec while lane B uses the terminal moves the epoch's holds to the successor",
  async () => {
    await withTtyLanes(async (lanes) => {
      const { b, openPty, owner, endEpoch, terminals, retainForExec, admitSuccessor } = lanes;
      const { sharedFs, identity } = lanes;
      const { slave, slot, masterId, slaveId } = openPty();
      expect(await b.run<FdstatResult>(RelayLaneOp.FDSTAT, slave)).toMatchObject({ errno: 0 });
      const transfers = [await retainForExec(masterId), await retainForExec(slaveId)];
      await endEpoch();
      expect(terminals.readSlot(slot).live).toBe(true);
      const successor = await admitSuccessor(transfers.filter((id) => id !== undefined));
      expect(successor.tty.describe(masterId).endpointId).toBe(masterId);
      successor.tty.close(masterId);
      await owner.settled();
      expect(slaveHungUp(lanes, slot)).toBe(true);
      expect(owner.faults).toEqual([]);
      await sharedFs.reapProcess(identity);
    });
  },
  TEST_CAP_MS,
);
