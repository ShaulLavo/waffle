import { expect, test } from "bun:test";
import { EAGAIN } from "../core/control/errno.js";
import { PipeDirection } from "../core/slot-kind.js";
import { PipeController } from "../proc/pipes.js";
import { SharedPipe } from "../proc/pipe/shared-pipe.js";
import type { KernelProcessTable } from "../vfs/kernel/index.js";
import {
  EndpointHolds,
  HeldEndpointKind,
  type HeldDescription,
  type PipeEndRetirement,
} from "../vfs/kernel/endpoint-holds.js";
import { dispatchPhase2Op, type Phase2DispatchHost } from "../vfs/transport/kernel-ops-p2.js";
import { LANE_PAYLOAD_BYTES, VfsOpcode } from "../vfs/transport/lane-layout.js";
import { encodeSlotCloses } from "../vfs/transport/slot-description.js";
import type { VfsEngine } from "../vfs/engine.js";
import { ROOT_CALLER } from "../vfs/types.js";

// One CLOSE_MANY whose first entry is a held end's last close, which the kernel decides the lane
// releases, and whose second entry fails. The failed reply carries no verdicts, so the kernel
// must release the first entry's ring itself, and only once.

const PID = 7;
const HELD_FD = 3;
const FAILING_FD = 4;

class ClosingDescription implements HeldDescription {
  bound = 1;
  readonly pinned = false;
  constructor(readonly id: bigint) {}
  boundIn(): number {
    return this.bound;
  }
  whenUnpinned(): Promise<void> {
    return Promise.resolve();
  }
}

/** The process's slots: `HELD_FD` is the held end's last slot, and closing `FAILING_FD` throws. */
function closingProcess(holds: EndpointHolds<ClosingDescription>, end: ClosingDescription) {
  const failure = new Error("the second close failed");
  const fds = {
    releasing: (held: boolean, run: () => void) => holds.releasing(held, run),
    closeIfCurrent(fd: number): boolean {
      if (fd !== HELD_FD) throw failure;
      end.bound = 0;
      holds.unbound(end);
      return true;
    },
  };
  return { failure, processTable: { requireProcess: () => ({ fds }) } };
}

function host(processTable: unknown, replies: string[]): Phase2DispatchHost {
  const payload = new Uint8Array(LANE_PAYLOAD_BYTES);
  return {
    engine: undefined as unknown as VfsEngine,
    processTable: processTable as KernelProcessTable,
    canAdmit: () => true,
    finishOk: () => replies.push("ok"),
    finishReleasing: () => replies.push("releasing"),
    finishError: () => replies.push("error"),
    currentNamespaceEpoch: () => 0,
    getPayloadView: () => payload,
    bumpNamespaceEpoch() {},
  };
}

test("a failed CLOSE_MANY releases the held entry's ring once, in the kernel", async () => {
  const controller = new PipeController({ capacity: 64 });
  const shared = controller.sharedHandle();
  const reader = controller.retain(PID, PipeDirection.READ);
  const end = controller.retain(PID, PipeDirection.WRITE);
  // A second reference to the same write ring: one release leaves the pipe open, two close it.
  const extra = controller.retain(PID, PipeDirection.WRITE);
  const ring = {
    pipeId: shared.id,
    pid: PID,
    slot: end.slot,
    incarnation: end.incarnation,
    directoryWake: true,
  };
  const released: PipeEndRetirement[] = [];
  const holds = new EndpointHolds<ClosingDescription>(
    {},
    {
      holdsEndpoints: () => true,
      retire: (retirement) => {
        if (retirement.kind !== HeldEndpointKind.PIPE_RING) throw new Error("not a pipe end");
        released.push(retirement);
        new SharedPipe(shared).release({ ...retirement.ring, mode: retirement.direction });
      },
      ended: () => {},
    },
  );
  const description = new ClosingDescription(1n);
  holds.hold(description, {
    kind: HeldEndpointKind.PIPE_RING,
    ring,
    installer: PID,
    direction: PipeDirection.WRITE,
  });
  const { failure, processTable } = closingProcess(holds, description);
  const replies: string[] = [];
  const closes = [
    { fd: HELD_FD, incarnation: 0, held: true },
    { fd: FAILING_FD, incarnation: 0, held: true },
  ];
  const request = {
    opcode: VfsOpcode.CLOSE_MANY,
    flags: 0,
    arg0: BigInt(closes.length),
    arg1: 0n,
    arg2: 0n,
    payload: encodeSlotCloses(closes, 0, closes.length),
    caller: ROOT_CALLER,
  };
  const signal = new AbortController().signal;
  await expect(dispatchPhase2Op(host(processTable, replies), PID, request, signal)).rejects.toBe(
    failure,
  );
  expect(replies).toEqual([]);
  expect(released.map((retirement) => retirement.descriptionId)).toEqual([1n]);
  const buffer = [new Uint8Array(8)];
  // Released once: the extra reference still holds the write end open.
  expect(reader.tryRead(buffer)).toBe(-EAGAIN);
  extra.close();
  expect(reader.tryRead(buffer)).toBe(0);
});
