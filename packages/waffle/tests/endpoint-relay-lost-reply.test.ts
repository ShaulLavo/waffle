import { expect, test } from "bun:test";
import { EAGAIN } from "../core/control/errno.js";
import type { Stream } from "../core/descriptors.js";
import { PipeDirection } from "../core/slot-kind.js";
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

// Lane C, a thread of the process, holds a pipe end and closes its last slot. The kernel's reply
// tells C to release the ring, but C goes away before it reads that reply. The kernel must then
// release the ring itself, once, so the reader sees EOF.

const LANE_CONTROL_WORDS = 64;

class LaneGone extends Error {}

function closeWithoutReply(lane: KernelLane, fd: number): void {
  try {
    lane.call("fd_close", fd);
  } catch (error) {
    if (!(error instanceof LaneGone)) throw error;
  }
}

test(
  "a release the closing lane never collected is made by the kernel when the lane goes",
  async () => {
    await withRelayLanes(async ({ sharedFs, identity, unmapped, faults, pipe }) => {
      const connection = sharedFs.connectSibling(identity);
      let leaving = false;
      const c = createKernelLane({ client: connection, dispose() {} }, relayLanePreview1(), {
        sibling: true,
        // C leaves right after publishing its close, before it waits for the reply.
        onRequest: (opcode) => {
          if (leaving && opcode === VfsOpcode.CLOSE) throw new LaneGone();
        },
      });
      try {
        const { read, write, controller } = pipe(undefined, c);
        const reader = c.wasi.descriptors.get(read)!.resource as Stream;
        // A second reference to the write ring: one release leaves the pipe open, two close it.
        const extra = controller.retain(PIPE_PID, PipeDirection.WRITE);
        leaving = true;
        closeWithoutReply(c, write);
        const ctrl = new Int32Array(connection.sab, 0, LANE_CONTROL_WORDS);
        await eventually(() => Atomics.load(ctrl, WORD_STATE), LaneState.DONE);
        expect(Atomics.load(ctrl, WORD_REPLY_FLAGS) & ReplyFlagBit.RELEASE_HERE).toBe(
          ReplyFlagBit.RELEASE_HERE,
        );
        sharedFs.detachSibling(connection);
        const pipeId = controller.sharedHandle().id;
        await eventually(() => unmapped.includes(pipeId), true);
        expect(tryReadStream(reader)).toBe(-EAGAIN);
        extra.close();
        expect(tryReadStream(reader)).toBe(0);
        expect(faults).toEqual([]);
      } finally {
        c.dispose();
      }
    });
  },
  TEST_CAP_MS,
);
