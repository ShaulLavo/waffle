import { describe, expect, test } from "bun:test";
import { PipeDirection } from "../core/slot-kind.ts";
import {
  EndpointHolds,
  HeldEndpointKind,
  type EndpointHoldHooks,
  type EndpointRetirement,
  type HeldDescription,
} from "../vfs/kernel/endpoint-holds.ts";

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
  const retired: EndpointRetirement[] = [];
  const ended: bigint[] = [];
  const hooks: EndpointHoldHooks = {
    holdsEndpoints: () => true,
    retire: (retirement) => retired.push(retirement),
    ended: (descriptionId) => ended.push(descriptionId),
  };
  return { hooks, retired, ended };
}

function holding(id: bigint) {
  const hooks = recordingHooks();
  const holds = new EndpointHolds<FakeDescription>({}, hooks.hooks);
  const description = new FakeDescription(id);
  const ring = { pipeId: "pipe", pid: 7, slot: 1, incarnation: 1, directoryWake: true };
  holds.hold(description, {
    kind: HeldEndpointKind.PIPE_RING,
    ring,
    installer: 1,
    direction: PipeDirection.READ,
  });
  return { holds, hooks, description };
}

/** A terminal endpoint `endpointId` a lane of fs context `installer` installed and holds. */
function holdingTerminal(id: bigint, endpointId: number, installer: number) {
  const hooks = recordingHooks();
  const holds = new EndpointHolds<FakeDescription>({}, hooks.hooks);
  const description = new FakeDescription(id);
  holds.hold(description, { kind: HeldEndpointKind.TERMINAL, endpointId, installer });
  return { holds, hooks, description };
}

function close(holds: EndpointHolds<FakeDescription>, description: FakeDescription): void {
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
    const retired = hooks.retired[0];
    expect(retired?.kind === HeldEndpointKind.PIPE_RING && retired.ring.pipeId).toBe("pipe");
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

describe("terminal endpoint holds", () => {
  test("a holding lane's last close releases the terminal on that lane, and only there", () => {
    const { holds, hooks, description } = holdingTerminal(11n, 40, 1000);
    expect(holds.holds(description)).toBe(true);
    const release = holds.releasing(true, () => close(holds, description));
    expect(release).toBeDefined();
    expect(hooks.retired).toEqual([]);
    expect(hooks.ended).toEqual([11n]);
    expect(holds.holds(description)).toBe(false);
  });

  test("a last close from a lane that holds nothing sends the release to the installer's epoch", () => {
    const { holds, hooks, description } = holdingTerminal(12n, 41, 1001);
    expect(holds.releasing(false, () => close(holds, description))).toBeUndefined();
    expect(
      hooks.retired.map((r) => r.kind === HeldEndpointKind.TERMINAL && [r.endpointId, r.installer]),
    ).toEqual([[41, 1001]]);
  });

  test("a close that leaves another slot of the terminal releases nothing", () => {
    const { holds, hooks, description } = holdingTerminal(13n, 42, 1002);
    description.bound = 2;
    holds.unbound(description);
    expect(hooks.retired).toEqual([]);
    expect(hooks.ended).toEqual([]);
    expect(holds.holds(description)).toBe(true);
  });

  test("an exec predecessor's retirement leaves its terminals to the epoch it ends", () => {
    const { holds, hooks, description } = holdingTerminal(14n, 43, 1003);
    const pipe = holding(15n);
    holds.retireAll();
    pipe.holds.retireAll();
    // The owner releases the ended epoch's terminal holds as it retires the epoch's main image.
    expect(hooks.retired).toEqual([]);
    expect(hooks.ended).toEqual([14n]);
    expect(holds.holds(description)).toBe(false);
    // A pipe end's ring has no such owner: the kernel releases it.
    expect(pipe.hooks.retired.map((r) => r.descriptionId)).toEqual([15n]);
  });

  test("a release the lane never collected is reclaimed once, by the kernel", () => {
    const { holds, hooks, description } = holdingTerminal(16n, 44, 1004);
    const release = holds.releasing(true, () => close(holds, description));
    release!.reclaim();
    expect(hooks.retired.map((r) => r.descriptionId)).toEqual([16n]);
  });
});
