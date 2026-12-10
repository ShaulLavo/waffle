import { describe, expect, test } from "bun:test";
import { PipeDirection } from "../core/slot-kind.ts";
import {
  PipeRingHolds,
  type HeldDescription,
  type PipeEndRetirement,
  type PipeRingHooks,
} from "../vfs/kernel/pipe-ring-holds.ts";

class FakeDescription implements HeldDescription {
  bound = 1;
  pinned = false;
  constructor(readonly id: bigint) {}
  boundIn(): number {
    return this.bound;
  }
  whenUnpinned(): Promise<void> {
    return Promise.resolve();
  }
}

function recordingHooks() {
  const retired: PipeEndRetirement[] = [];
  const ended: bigint[] = [];
  const hooks: PipeRingHooks = {
    holdsRings: () => true,
    retire: (retirement) => retired.push(retirement),
    ended: (descriptionId) => ended.push(descriptionId),
  };
  return { hooks, retired, ended };
}

function holding(id: bigint) {
  const hooks = recordingHooks();
  const holds = new PipeRingHolds<FakeDescription>({}, hooks.hooks);
  const description = new FakeDescription(id);
  const ring = { pipeId: "pipe", pid: 7, slot: 1, incarnation: 1, directoryWake: true };
  holds.hold(description, { ring, installer: 1 }, PipeDirection.READ);
  return { holds, hooks, description };
}

function close(holds: PipeRingHolds<FakeDescription>, description: FakeDescription): void {
  description.bound = 0;
  holds.unbound(description);
}

describe("pipe ring holds", () => {
  test("a holding lane's last close releases the ring on that lane", () => {
    const { holds, hooks, description } = holding(1n);
    const release = holds.releasing(true, () => close(holds, description));
    expect(release).toBeDefined();
    expect(hooks.retired).toEqual([]);
    expect(hooks.ended).toEqual([1n]);
  });

  test("a lane that does not hold the ring leaves the release to the kernel", () => {
    const { holds, hooks, description } = holding(2n);
    expect(holds.releasing(false, () => close(holds, description))).toBeUndefined();
    expect(hooks.retired.map((r) => r.descriptionId)).toEqual([2n]);
  });

  test("a pinned end is released by the kernel once unpinned", () => {
    const { holds, hooks, description } = holding(3n);
    description.pinned = true;
    expect(holds.releasing(true, () => close(holds, description))).toBeUndefined();
    expect(hooks.retired.map((r) => r.descriptionId)).toEqual([3n]);
  });

  test("a release decided by a request that then fails is released by the kernel", () => {
    const { holds, hooks, description } = holding(4n);
    const failure = new Error("a later close failed");
    const closeThenFail = () => {
      close(holds, description);
      throw failure;
    };
    expect(() => holds.releasing(true, closeThenFail)).toThrow(failure);
    expect(hooks.retired.map((r) => r.descriptionId)).toEqual([4n]);
    expect(hooks.retired[0]?.ring.pipeId).toBe("pipe");
  });

  test("a release the lane never collected is reclaimed by the kernel", () => {
    const { holds, hooks, description } = holding(5n);
    const release = holds.releasing(true, () => close(holds, description));
    expect(release).toBeDefined();
    release!.reclaim();
    expect(hooks.retired.map((r) => r.descriptionId)).toEqual([5n]);
  });

  test("a reclaim after the process exited leaves the ring to its revocation", () => {
    const { holds, hooks, description } = holding(6n);
    const release = holds.releasing(true, () => close(holds, description));
    holds.forget();
    release!.reclaim();
    expect(hooks.retired).toEqual([]);
  });
});
