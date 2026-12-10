import { expect, test } from "bun:test";
import type { SharedFilesystem } from "../browser/shared-fs.js";
import { EAGAIN } from "../core/control/errno.js";
import type { Stream } from "../core/descriptors.js";
import { PipeDirection } from "../core/slot-kind.js";
import type { VfsConnection, VfsIdentity } from "../vfs/runtime-bridge.js";
import {
  LaneState,
  ReplyFlagBit,
  VfsOpcode,
  WORD_REPLY_FLAGS,
  WORD_STATE,
} from "../vfs/transport/lane-layout.js";
import { createKernelLane, type KernelLane } from "./fixtures/kernel-lane.js";
import { relayLanePreview1 } from "./fixtures/relay-lane-ops.js";
import {
  eventually,
  PIPE_PID,
  TEST_CAP_MS,
  tryReadStream,
  withRelayLanes,
} from "./fixtures/relay-lanes.js";

// A thread of the process holds a pipe end and closes its last slot. The kernel's reply tells the
// thread to release the ring. Whichever of the thread and the kernel claims that reply releases
// the ring, exactly once: the kernel when the thread goes before reading the reply, the thread
// when it read the reply before it went.

const LANE_CONTROL_WORDS = 64;

class LaneGone extends Error {}

/** A thread's lane that can go away right after it publishes its next close. */
interface SiblingLane {
  readonly lane: KernelLane;
  readonly connection: VfsConnection;
  /**
   * Publish a close of `fd` and stop before reading its reply, which asks for a release. The
   * caller then ends the lane's attachment.
   */
  closeUncollected(fd: number): Promise<void>;
}

function siblingLane(sharedFs: SharedFilesystem, identity: VfsIdentity): SiblingLane {
  const connection = sharedFs.connectSibling(identity);
  let leaving = false;
  const lane = createKernelLane({ client: connection, dispose() {} }, relayLanePreview1(), {
    sibling: true,
    onRequest: (opcode) => {
      if (leaving && opcode === VfsOpcode.CLOSE) throw new LaneGone();
    },
  });
  return {
    lane,
    connection,
    async closeUncollected(fd) {
      leaving = true;
      try {
        lane.call("fd_close", fd);
      } catch (error) {
        if (!(error instanceof LaneGone)) throw error;
      }
      const ctrl = new Int32Array(connection.sab, 0, LANE_CONTROL_WORDS);
      await eventually(() => Atomics.load(ctrl, WORD_STATE), LaneState.DONE);
      expect(Atomics.load(ctrl, WORD_REPLY_FLAGS) & ReplyFlagBit.RELEASE_HERE).toBe(
        ReplyFlagBit.RELEASE_HERE,
      );
    },
  };
}

function streamOf(lane: KernelLane, fd: number): Stream {
  return lane.wasi.descriptors.get(fd)!.resource as Stream;
}

test(
  "a release the closing lane never collected is made by the kernel when the lane goes",
  async () => {
    await withRelayLanes(async ({ sharedFs, identity, unmapped, faults, pipe }) => {
      const c = siblingLane(sharedFs, identity);
      try {
        const { read, write, controller } = pipe(undefined, c.lane);
        const reader = streamOf(c.lane, read);
        // A second reference to the write ring: one release leaves the pipe open, two close it.
        const extra = controller.retain(PIPE_PID, PipeDirection.WRITE);
        await c.closeUncollected(write);
        sharedFs.detachSibling(c.connection);
        const pipeId = controller.sharedHandle().id;
        await eventually(() => unmapped.includes(pipeId), true);
        expect(tryReadStream(reader)).toBe(-EAGAIN);
        extra.close();
        expect(tryReadStream(reader)).toBe(0);
        expect(faults).toEqual([]);
      } finally {
        c.lane.dispose();
      }
    });
  },
  TEST_CAP_MS,
);

test(
  "a release the closing lane collected is not made again by the kernel when the lane goes",
  async () => {
    await withRelayLanes(async ({ sharedFs, identity, mapped, faults, pipe }) => {
      const c = siblingLane(sharedFs, identity);
      const d = siblingLane(sharedFs, identity);
      try {
        const first = pipe(undefined, c.lane);
        const reader = streamOf(c.lane, first.read);
        const extra = first.controller.retain(PIPE_PID, PipeDirection.WRITE);
        // C reads its close reply, claims it and releases the ring, then goes with no request
        // after it: the kernel still records that reply's release as handed to C.
        expect(c.lane.call("fd_close", first.write)).toBe(0);
        sharedFs.detachSibling(c.connection);
        // D goes after C with a reply it never read, so the kernel releases D's ring. The kernel
        // asks the page for each pipe in the order it releases them, so once it asks for D's
        // pipe it has made every release C's departure would have caused.
        const second = pipe(undefined, d.lane);
        await d.closeUncollected(second.write);
        sharedFs.detachSibling(d.connection);
        await eventually(() => mapped.includes(second.controller.sharedHandle().id), true);
        expect(mapped).not.toContain(first.controller.sharedHandle().id);
        expect(tryReadStream(reader)).toBe(-EAGAIN);
        extra.close();
        expect(tryReadStream(reader)).toBe(0);
        expect(faults).toEqual([]);
      } finally {
        c.lane.dispose();
        d.lane.dispose();
      }
    });
  },
  TEST_CAP_MS,
);

test(
  "a re-attach that replaces the lane's attachment makes the release the old one never collected",
  async () => {
    await withRelayLanes(async ({ sharedFs, identity, unmapped, faults, pipe }) => {
      const c = siblingLane(sharedFs, identity);
      try {
        const { read, write, controller } = pipe(undefined, c.lane);
        const reader = streamOf(c.lane, read);
        const extra = controller.retain(PIPE_PID, PipeDirection.WRITE);
        await c.closeUncollected(write);
        // Connect the same lane again without detaching it first: the new client never saw the
        // old attachment's reply, so the kernel releases the ring when the old attachment ends.
        sharedFs.connect(c.connection);
        const pipeId = controller.sharedHandle().id;
        await eventually(() => unmapped.includes(pipeId), true);
        expect(tryReadStream(reader)).toBe(-EAGAIN);
        extra.close();
        expect(tryReadStream(reader)).toBe(0);
        expect(faults).toEqual([]);
      } finally {
        c.lane.dispose();
      }
    });
  },
  TEST_CAP_MS,
);
