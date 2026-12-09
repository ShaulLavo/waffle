import { expect, test } from "bun:test";
import { describeResource, DescriptorTable } from "../core/descriptors.js";
import { RIGHT_FD_WRITE, RIGHT_POLL_FD_READWRITE } from "../core/rights.js";
import { PipeController, PipeErrno } from "../proc/pipes.js";
import { inheritSpawnDescriptors } from "../proc/supervisor/helpers.js";
import { createKernelLane, type KernelLane } from "./fixtures/kernel-lane.js";
import { guestModule } from "./fixtures/publication-wasm.js";
import { connectTestVfsIdentity, createTestVfsIdentity } from "./vfs-test-fs.js";

// Pipe EOF and EPIPE must follow the last close of an end, whichever table and whichever close
// path (close, dup2, closefrom, spawn inheritance, exit) drops it, even when the end is backed by
// a kernel slot.

const PARENT = 10;
const CHILD = 11;
const PIPE_WRITE_RIGHTS = RIGHT_FD_WRITE | RIGHT_POLL_FD_READWRITE;

const statModule = guestModule("wasi_snapshot_preview1", [
  { name: "fd_filestat_get", parameters: ["i32", "i32"] },
]);

function withLane(run: (lane: KernelLane) => void): void {
  const lane = createKernelLane(connectTestVfsIdentity(createTestVfsIdentity()), statModule);
  try {
    run(lane);
  } finally {
    lane.dispose();
  }
}

function writerRights() {
  return { rightsBase: PIPE_WRITE_RIGHTS, rightsInheriting: 0n };
}

test("a spawned child that inherits a slot-backed pipe end releases it on its own close", () => {
  withLane((lane) => {
    const pipe = new PipeController({ capacity: 64 });
    const reader = pipe.retain(PARENT, "read");
    const parentWriter = lane.wasi.descriptors.add(
      describeResource(pipe.retain(PARENT, "write")),
      writerRights(),
    );
    const child = new DescriptorTable();
    inheritSpawnDescriptors(
      CHILD,
      [{ parent: parentWriter, child: 1 }],
      lane.wasi.descriptors,
      child,
      new Set(),
    );
    lane.wasi.descriptors.close(parentWriter);
    expect(reader.tryRead([new Uint8Array(4)])).toBe(-PipeErrno.AGAIN);
    child.close(1);
    expect(reader.tryRead([new Uint8Array(4)])).toBe(0);
  });
});
