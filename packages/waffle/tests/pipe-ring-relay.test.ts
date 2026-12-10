import { expect, test } from "bun:test";
import { PipeDirection } from "../core/slot-kind.js";
import { PipeController, type PipeSharedHandle } from "../proc/pipes.js";
import { Errno } from "../vfs/errno.js";
import { EndpointIoOp, EndpointReadiness } from "../vfs/transport/lane-layout.js";
import { PipeRingRelay, type PipeRelayTarget } from "../vfs/worker/pipe-ring-relay.js";

const PID = 1;
/** The installer of the pipe's own root, which the page serves. */
const OWN_INSTALLER = 1;
/** An installer of another root, which the page refuses. */
const FOREIGN_INSTALLER = 2;

/** A page that serves `handle` only to `OWN_INSTALLER`, recording every map it is asked for. */
function rootCheckingSource(handle: PipeSharedHandle) {
  const maps: number[] = [];
  const unmaps: string[] = [];
  return {
    maps,
    unmaps,
    source: {
      map(pipeId: string, installer: number) {
        maps.push(installer);
        const served = pipeId === handle.id && installer === OWN_INSTALLER;
        return Promise.resolve(served ? handle : undefined);
      },
      unmap(pipeId: string) {
        unmaps.push(pipeId);
      },
    },
  };
}

function writerTarget(
  controller: PipeController,
  descriptionId: bigint,
  installer: number,
): PipeRelayTarget {
  const end = controller.retain(PID, PipeDirection.WRITE).handle();
  return {
    ring: {
      pipeId: end.id,
      pid: end.pid,
      slot: end.slot,
      incarnation: end.incarnation,
      directoryWake: false,
    },
    direction: PipeDirection.WRITE,
    descriptionId,
    installer,
  };
}

function poll(relay: PipeRingRelay, target: PipeRelayTarget) {
  return relay.serve(target, EndpointIoOp.POLL, new Uint8Array(), 0, new Uint8Array());
}

test("a refused map is not kept, so the pipe's own root still maps it afterwards", async () => {
  const controller = new PipeController({ capacity: 8 });
  try {
    // An open reader leaves the pipe writable.
    controller.retain(PID, PipeDirection.READ);
    const page = rootCheckingSource(controller.sharedHandle());
    const relay = new PipeRingRelay(page.source);
    const foreign = writerTarget(controller, 1n, FOREIGN_INSTALLER);
    const own = writerTarget(controller, 2n, OWN_INSTALLER);

    // Another root's description names the pipe first and is refused.
    await expect(poll(relay, foreign)).rejects.toMatchObject({ errno: Errno.ENOTSUP });
    expect(relay.mapped).toBe(0);

    // The pipe's own root asks again and is served, rather than finding the refusal.
    const reply = await poll(relay, own);
    expect(reply.res & BigInt(EndpointReadiness.WRITABLE)).toBe(BigInt(EndpointReadiness.WRITABLE));
    expect(page.maps).toEqual([FOREIGN_INSTALLER, OWN_INSTALLER]);
    expect(relay.mapped).toBe(1);

    // The refused description held no share of the mapping: the served one's end unmaps it.
    relay.ended(foreign.descriptionId);
    expect(page.unmaps).toEqual([]);
    relay.ended(own.descriptionId);
    expect(page.unmaps).toEqual([controller.sharedHandle().id]);
  } finally {
    controller.dispose();
  }
});

test("descriptions that name a mapped pipe share its mapping without another map", async () => {
  const controller = new PipeController({ capacity: 8 });
  try {
    const page = rootCheckingSource(controller.sharedHandle());
    const relay = new PipeRingRelay(page.source);
    const first = writerTarget(controller, 1n, OWN_INSTALLER);
    const second = writerTarget(controller, 2n, FOREIGN_INSTALLER);
    await poll(relay, first);
    // The page checks each map, not each description: this one reuses the mapping.
    await poll(relay, second);
    expect(page.maps).toEqual([OWN_INSTALLER]);
    relay.ended(first.descriptionId);
    expect(page.unmaps).toEqual([]);
    relay.ended(second.descriptionId);
    expect(page.unmaps).toEqual([controller.sharedHandle().id]);
  } finally {
    controller.dispose();
  }
});
