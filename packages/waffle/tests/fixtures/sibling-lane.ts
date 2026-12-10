import { expect } from "bun:test";
import type { SharedFilesystem } from "../../browser/shared-fs.js";
import type { VfsConnection, VfsIdentity } from "../../vfs/runtime-bridge.js";
import {
  LaneState,
  ReplyFlagBit,
  VfsOpcode,
  WORD_REPLY_FLAGS,
  WORD_STATE,
} from "../../vfs/transport/lane-layout.js";
import { createKernelLane, type KernelLane } from "./kernel-lane.js";
import { relayLanePreview1 } from "./relay-lane-ops.js";
import { eventually } from "./relay-lanes.js";

// A thread of the process, on the test's thread, that can go away between publishing its close
// and reading the reply, whose release the kernel then makes when the lane goes.

const LANE_CONTROL_WORDS = 64;

class LaneGone extends Error {}

/** A thread's lane that can go away right after it publishes its next close. */
export interface SiblingLane {
  readonly lane: KernelLane;
  readonly connection: VfsConnection;
  /**
   * Publish a close of `fd` and stop before reading its reply, which asks for a release. The
   * caller then ends the lane's attachment.
   */
  closeUncollected(fd: number): Promise<void>;
}

export function siblingLane(sharedFs: SharedFilesystem, identity: VfsIdentity): SiblingLane {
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
