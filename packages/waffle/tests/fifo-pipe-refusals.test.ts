import { afterEach, expect, test } from "bun:test";
import { PipeDirection } from "../core/slot-kind.js";
import { PipeController } from "../proc/pipes.js";
import { SharedPipe } from "../proc/pipe/shared-pipe.js";
import {
  INCARNATION_SHIFT,
  LAST_INCARNATION,
  RING_EPOCH_AT,
  pipeRingOffset,
} from "../proc/pipe/ring.js";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import { EndpointIoOp } from "../vfs/transport/lane-layout.js";
import { PipeRingRelay, fifoPipe } from "../vfs/worker/pipe-ring-relay.js";

// The kernel reserves a FIFO's ends on its pipe through `fifoPipe`. A refusal from the pipe layer,
// such as a holder slot with no incarnation left, reaches the opener as its own errno, never `EIO`,
// and once the FIFO's node ended its mapping, a relayed transfer fails closed and maps nothing.
const controllers: PipeController[] = [];
afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose();
});

test("a FIFO end whose holder slot has no incarnation left fails ENFILE", async () => {
  const controller = new PipeController({ relay: "manual", capacity: 64, reopenable: true });
  controllers.push(controller);
  const handle = controller.sharedHandle();
  const fifo = fifoPipe(new SharedPipe(handle));
  const signal = new AbortController().signal;
  const reader = await fifo.reserve(PipeDirection.READ, signal);
  const writer = await fifo.reserve(PipeDirection.WRITE, signal);
  if (!reader || !writer) throw new Error("the pipe closed");
  fifo.release(writer);
  const offset = pipeRingOffset({ ...handle, mode: PipeDirection.WRITE, slot: writer.ring.slot });
  const epoch = new Int32Array(handle.buffer, offset + RING_EPOCH_AT, 1);
  Atomics.store(epoch, 0, LAST_INCARNATION << INCARNATION_SHIFT);
  const error = await fifo.reserve(PipeDirection.WRITE, signal).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(VfsErrnoError);
  expect(error).toMatchObject({ errno: Errno.ENFILE });
  fifo.release(reader);
});

test("a transfer on a FIFO end after its node ended the mapping fails and maps nothing", async () => {
  const controller = new PipeController({ relay: "manual", capacity: 64, reopenable: true });
  controllers.push(controller);
  const mapped: string[] = [];
  const unmapped: string[] = [];
  const relay = new PipeRingRelay({
    map: async (pipeId) => {
      mapped.push(pipeId);
      return controller.sharedHandle();
    },
    unmap: (pipeId) => unmapped.push(pipeId),
  });
  const user = 7n;
  const fifo = relay.adoptFifo(controller.sharedHandle(), user);
  const reader = await fifo.reserve(PipeDirection.READ, new AbortController().signal);
  if (!reader) throw new Error("the pipe closed");
  const target = {
    ring: reader.ring,
    direction: PipeDirection.READ,
    descriptionId: user,
    adopted: true,
    writerOpen: () => false,
  } as const;
  const reply = new Uint8Array(8);
  const live = await relay.serve(target, EndpointIoOp.READ, new Uint8Array(0), 8, reply);
  expect(live.replyBytes).toBe(0);
  relay.ended(user);
  expect(relay.mapped).toBe(0);
  const error = await relay
    .serve(target, EndpointIoOp.READ, new Uint8Array(0), 8, reply)
    .catch((caught: unknown) => caught);
  expect(error).toMatchObject({ errno: Errno.ENOTSUP });
  expect(relay.mapped).toBe(0);
  expect(mapped).toEqual([]);
  expect(unmapped).toEqual([controller.sharedHandle().id]);
});
