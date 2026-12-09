import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import {
  SharedMemoryLedger,
  bytes,
  declareSharedMemoryPlatform,
  type GroupMemorySource,
  type ReservationSizing,
  type SharedMemoryPlatform,
  type WasmPages,
} from "../memory/reservations.js";
import {
  GroupErrno,
  GroupOp,
  PAGE_BYTES,
  STARTUP_REVOKED,
  WAIT_CLOSED,
  WAIT_EPOCH,
  type MemoryGroupMemberRequest,
} from "../group/protocol.js";
import { holdMemberLifetime } from "../group/member.js";
import {
  holdLifetimeArm,
  LifetimeAnchors,
  RECHECK_MS,
  useLifetimeRecheckClock,
  type LifetimeRecheckClock,
} from "../core/lifetime.js";
import { MemoryGroups, type MemberLease, type MemoryGroupOwner } from "../group/state.js";
import { FakeLocks } from "./fixtures/fake-locks.js";

// Plan group-futex-retirement, gap 1. Bun has no Web Locks, so these tests install an in-memory
// lock manager and check the owner's bookkeeping and its exit proof; the browser regression
// tests (tests/running-member-reuse-browser-runner.ts) check real threads and a real guest.
class FakeRecheckClock implements LifetimeRecheckClock {
  private readonly timers = new Set<() => Promise<void>>();
  readonly delays: number[] = [];

  get pending(): number {
    return this.timers.size;
  }

  schedule(run: () => Promise<void>, ms: number): () => void {
    this.delays.push(ms);
    this.timers.add(run);
    return () => {
      this.timers.delete(run);
    };
  }

  async tick(): Promise<void> {
    const due = Array.from(this.timers);
    this.timers.clear();
    await Promise.all(due.map((run) => run()));
  }
}

let locks: FakeLocks;
let recheckClock: FakeRecheckClock;
let restoreRecheckClock: (() => void) | undefined;
beforeEach(() => {
  locks = new FakeLocks();
  Object.defineProperty(globalThis.navigator, "locks", { value: locks, configurable: true });
  recheckClock = new FakeRecheckClock();
  restoreRecheckClock = useLifetimeRecheckClock(locks, recheckClock);
});
/**
 * Exit waits the owner started in this case. Each one re-checks its proof every `RECHECK_MS` until
 * it ends, proven or found unprovable, and its timer would otherwise outlive the case.
 */
const exitWaits = new Set<LifetimeAnchors>();
// Installed in beforeAll, not at load: when a name filter skips every case, Bun skips afterAll
// too, and a spy installed at load would leak into later files.
let awaitExitSpy: ReturnType<typeof spyOn> | undefined;
beforeAll(() => {
  const awaitExit = LifetimeAnchors.prototype.awaitExit;
  awaitExitSpy = spyOn(LifetimeAnchors.prototype, "awaitExit").mockImplementation(function (
    this: LifetimeAnchors,
    ...args: Parameters<LifetimeAnchors["awaitExit"]>
  ) {
    exitWaits.add(this);
    return awaitExit.apply(this, args);
  });
});
afterAll(() => awaitExitSpy?.mockRestore());

/** Exit waits that have not ended. Private on purpose: the owner exposes no recheck state. */
const pendingExitWaits = () => Array.from(exitWaits).filter((wait) => !Reflect.get(wait, "over"));

/** Every other client exits, as at the end of a case, and each exit wait this case started ends. */
async function settleExitWaits(): Promise<void> {
  locks.exitOthers();
  await until(async () => {
    if (pendingExitWaits().length && recheckClock.pending) await recheckClock.tick();
    return !pendingExitWaits().length;
  }, "every exit wait in this case ends");
  expect(recheckClock.pending).toBe(0);
  exitWaits.clear();
}

afterEach(async () => {
  await settleExitWaits();
  restoreRecheckClock?.();
  restoreRecheckClock = undefined;
  Reflect.deleteProperty(globalThis.navigator, "locks");
});

/** Settles microtasks and timers until `done`; the cap only catches a hang. */
async function until(
  done: () => boolean | Promise<boolean>,
  what: string,
  capMs = 8_000,
): Promise<void> {
  const cap = Date.now() + capMs;
  while (!(await done())) {
    if (Date.now() > cap) throw new Error(`timed out waiting until ${what}`);
    await Bun.sleep(1);
  }
}

/** Lets the owner act on a hint. */
const settle = () => Bun.sleep(50);
/** Fires every scheduled backstop re-check and waits for each proof query to complete. */
const rechecks = () => recheckClock.tick();
// Several cases wait out the backstop; these are hang caps, not durations.
setDefaultTimeout(20_000);

let clients = 0;
/**
 * The member's Worker takes its lifetime locks before guest code, as browser/worker.ts does,
 * reports its lock client id on its port and waits for the owner's acknowledgement. With
 * `withheld` (see `withholdReports`) the owner never reads the report, so the agent waits
 * forever; this then resolves once the report was sent.
 */
async function startAgent(
  request: MemoryGroupMemberRequest,
  withheld?: readonly MessageEvent[],
): Promise<string> {
  const client = `agent-${++clients}`;
  const running = locks.as(client, () => holdMemberLifetime(request));
  if (!withheld) {
    await running;
    return client;
  }
  let failure: unknown;
  running.catch((error: unknown) => (failure = error));
  await until(() => failure !== undefined || withheld.length > 0, "the agent sent its report");
  if (failure !== undefined) throw failure;
  return client;
}

/**
 * Keeps every message the owner's end of a member's port receives from the owner, as a Firefox
 * report can arrive only after the page stopped the Worker. Private on purpose: test-only.
 */
function withholdReports(owner: MemoryGroupOwner, lease: MemberLease) {
  const member = (Reflect.get(owner, "members") as object[])[lease.index]!;
  const port = Reflect.get(member, "port") as MessagePort;
  const deliver = port.onmessage!;
  const held: MessageEvent[] = [];
  port.onmessage = (event) => held.push(event);
  return { held, deliver: (event: MessageEvent) => deliver.call(port, event) };
}

/** Private on purpose: whether the owner received the member's client id report. */
function identified(owner: MemoryGroupOwner, lease: MemberLease): boolean {
  const member = (Reflect.get(owner, "members") as unknown[])[lease.index];
  const lifetime = member && Reflect.get(member, "lifetime");
  return lifetime !== undefined && Reflect.get(lifetime, "agent") !== undefined;
}

/** A same-origin guest that read a name from `query()`: steals it, and keeps it if asked. */
function steal(name: string, keep = false): () => void {
  const kept = Promise.withResolvers<void>();
  const take = () => locks.request(name, { steal: true }, () => (keep ? kept.promise : undefined));
  void locks.as("guest", take).catch(() => {});
  return () => kept.resolve();
}

const exiting = (owner: MemoryGroupOwner) => owner.snapshot().exiting;

function group() {
  const groups = new MemoryGroups({ stackBytes: 64 * 1024, maximumPages: 16 });
  const leader = groups.admit(1, "d", "new");
  leader.launch().request.port.close();
  const owner = groups.owner(leader.group)!;
  let pid = 2;
  /**
   * Admits and launches a member whose agent holds its lifetime locks. `report` false keeps its
   * report from the owner, so the owner never learns the agent's client id.
   */
  const join = async (report = true) => {
    const lease = groups.admit(pid++, "d", leader.group);
    const { request } = lease.launch();
    const withheld = report ? undefined : withholdReports(owner, lease).held;
    const agent = await startAgent(request, withheld);
    if (report) expect(identified(owner, lease)).toBe(true);
    request.port.close();
    return { lease, request, agent };
  };
  const op = (lease: MemberLease, code: number, a = 0, b = 0) => owner.request(lease, code, a, b);
  const stop = (lease: MemberLease) => {
    lease.stopRequested();
    lease.stopped();
  };
  /** Stops a member and lets its thread exit, as a terminated idle Worker does. */
  const retire = async (member: { lease: MemberLease; agent: string }) => {
    stop(member.lease);
    locks.exit(member.agent);
    await until(() => exiting(owner) === 0, "the member's exit is proven");
  };
  const end = () => stop(leader);
  return { groups, owner, join, op, stop, retire, end };
}

test("a busy member's chunk is withheld until its thread exits", async () => {
  const { owner, join, op, stop, retire, end } = group();
  const busy = await join(),
    keeper = await join();
  const { exit, anchors } = busy.request.lifetime!;
  const prefix = /^(waffle-group-[\da-f-]{36})-exit-[\da-f-]{36}$/.exec(exit)?.[1];
  expect(prefix).toBeDefined();
  expect(anchors).toHaveLength(2);
  for (const anchor of anchors) expect(anchor.startsWith(`${prefix}-anchor-`)).toBe(true);
  expect(keeper.request.lifetime!.exit.startsWith(prefix!)).toBe(false);
  const [page] = op(busy.lease, GroupOp.GROW, 2);
  stop(busy.lease);
  expect(owner.snapshot()).toMatchObject({ exiting: 1, quarantinedBytes: 2 * PAGE_BYTES });
  await settle();
  expect(op(keeper.lease, GroupOp.GROW, 2)[0]).not.toBe(page);
  locks.exit(busy.agent);
  await until(() => exiting(owner) === 0, "the busy member's exit is proven");
  expect(owner.snapshot()).toMatchObject({ exiting: 0, quarantinedBytes: 0, exitFailures: 0 });
  expect(op(keeper.lease, GroupOp.GROW, 2)[0]).toBe(page!);
  await retire(keeper);
  end();
});

test("a member parked in a closed futex wait is reused at once, with no exit-lock request", async () => {
  const { owner, join, op, stop, retire, end } = group();
  const sleeper = await join(),
    keeper = await join();
  const { exit, anchors } = sleeper.request.lifetime!;
  const [page] = op(sleeper.lease, GroupOp.GROW, 1);
  // The member's published wait record: odd epoch, as group/member.ts writes before parking.
  Atomics.store(new Int32Array(sleeper.request.reply), WAIT_EPOCH, 1);
  stop(sleeper.lease);
  expect(owner.snapshot()).toMatchObject({ exiting: 0, quarantinedBytes: 0 });
  expect(locks.queued(exit)).toEqual([]);
  expect(op(keeper.lease, GroupOp.GROW, 1)[0]).toBe(page!);
  // The owner let go of the anchors, so the parked agent's queued requests were granted.
  await until(
    () => anchors.every((anchor) => locks.holder(anchor) === sleeper.agent),
    "the parked agent holds the anchors",
  );
  await retire(keeper);
  end();
});

test("a region an exiting member held keeps its memory after its last live holder leaves", async () => {
  const { owner, join, op, stop, retire, end } = group();
  const busy = await join(),
    keeper = await join();
  const [, handle] = op(busy.lease, GroupOp.CREATE, 2 * PAGE_BYTES, PAGE_BYTES);
  expect(op(keeper.lease, GroupOp.ATTACH, handle!)[0]).toBe(0);
  stop(busy.lease);
  expect(op(keeper.lease, GroupOp.DETACH, handle!)[0]).toBe(0);
  // Its handle is dead, but its memory waits for the busy member's exit proof.
  expect(owner.snapshot()).toMatchObject({
    regions: 0,
    exiting: 1,
    quarantinedBytes: 2 * PAGE_BYTES,
  });
  const free = owner.snapshot().freeBytes;
  locks.exit(busy.agent);
  await until(() => exiting(owner) === 0, "the busy member's exit is proven");
  expect(owner.snapshot()).toMatchObject({ regions: 0, exiting: 0, quarantinedBytes: 0 });
  expect(owner.snapshot().freeBytes).toBe(free + 2 * PAGE_BYTES);
  await retire(keeper);
  end();
});

// bun-wasm PR 900: a live member re-attached the stopped member's last-held region by its
// handle while the exit was unproven, gaining memory a still-running thread could write and a
// hold the stop should have ended. Before PR 548 the region was freed at release (BADF).
test("a region whose last holder is an exiting member cannot be attached again", async () => {
  const { owner, join, op, stop, retire, end } = group();
  const busy = await join(),
    keeper = await join();
  const [, handle] = op(busy.lease, GroupOp.CREATE, 2 * PAGE_BYTES, PAGE_BYTES);
  const holds = owner.snapshot().holds;
  stop(busy.lease);
  expect(owner.snapshot()).toMatchObject({
    holds: holds - 1,
    regions: 0,
    exiting: 1,
    quarantinedBytes: 2 * PAGE_BYTES,
  });
  expect(op(keeper.lease, GroupOp.ATTACH, handle!)[0]).toBe(-GroupErrno.BADF);
  expect(owner.snapshot()).toMatchObject({ holds: holds - 1, regions: 0 });
  // Its memory still comes back only with the proof, and only once.
  const free = owner.snapshot().freeBytes;
  locks.exit(busy.agent);
  await until(() => exiting(owner) === 0, "the busy member's exit is proven");
  expect(owner.snapshot()).toMatchObject({ quarantinedBytes: 0, freeBytes: free + 2 * PAGE_BYTES });
  expect(op(keeper.lease, GroupOp.ATTACH, handle!)[0]).toBe(-GroupErrno.BADF);
  await retire(keeper);
  end();
});

test("a small region's arena page returns only with its exiting holder's proof", async () => {
  const { owner, join, op, stop, retire, end } = group();
  const busy = await join(),
    keeper = await join();
  const [, handle] = op(busy.lease, GroupOp.CREATE, 64, 16);
  const free = owner.snapshot().freeBytes;
  stop(busy.lease);
  expect(owner.snapshot()).toMatchObject({ regions: 0, exiting: 1, quarantinedBytes: 64 });
  expect(op(keeper.lease, GroupOp.ATTACH, handle!)[0]).toBe(-GroupErrno.BADF);
  expect(owner.snapshot().freeBytes).toBe(free);
  locks.exit(busy.agent);
  await until(() => exiting(owner) === 0, "the busy member's exit is proven");
  // The arena held only this region, so its page goes back to the free list.
  expect(owner.snapshot()).toMatchObject({ quarantinedBytes: 0, freeBytes: free + PAGE_BYTES });
  await retire(keeper);
  end();
});

test("a region held by two exiting members returns only with the second proof", async () => {
  const { owner, join, op, stop, retire, end } = group();
  const first = await join(),
    second = await join(),
    keeper = await join();
  const [, handle] = op(first.lease, GroupOp.CREATE, 2 * PAGE_BYTES, PAGE_BYTES);
  expect(op(second.lease, GroupOp.ATTACH, handle!)[0]).toBe(0);
  stop(first.lease);
  // The second member still holds it: the handle stays live.
  expect(owner.snapshot()).toMatchObject({ regions: 1, quarantinedBytes: 0 });
  stop(second.lease);
  expect(owner.snapshot()).toMatchObject({
    regions: 0,
    exiting: 2,
    quarantinedBytes: 2 * PAGE_BYTES,
  });
  const free = owner.snapshot().freeBytes;
  locks.exit(first.agent);
  await until(() => exiting(owner) === 1, "the first member's exit is proven");
  expect(owner.snapshot()).toMatchObject({ quarantinedBytes: 2 * PAGE_BYTES, freeBytes: free });
  locks.exit(second.agent);
  await until(() => exiting(owner) === 0, "the second member's exit is proven");
  expect(owner.snapshot()).toMatchObject({ quarantinedBytes: 0, freeBytes: free + 2 * PAGE_BYTES });
  expect(op(keeper.lease, GroupOp.ATTACH, handle!)[0]).toBe(-GroupErrno.BADF);
  await retire(keeper);
  end();
});

test("a guest that steals the exit lock from a running member cannot free its pages", async () => {
  const { owner, join, op, stop, retire, end } = group();
  const busy = await join(),
    keeper = await join();
  const { exit } = busy.request.lifetime!;
  const [page] = op(busy.lease, GroupOp.GROW, 2);
  steal(exit);
  stop(busy.lease);
  // The owner was granted the exit lock: a hint, which its anchors do not confirm.
  await until(() => locks.holder(exit) === "page", "the owner holds the stolen exit lock");
  await rechecks();
  expect(owner.snapshot()).toMatchObject({ exiting: 1, quarantinedBytes: 2 * PAGE_BYTES });
  expect(op(keeper.lease, GroupOp.GROW, 2)[0]).not.toBe(page);
  // A steal after the stop is the same hint.
  steal(exit);
  await settle();
  expect(owner.snapshot()).toMatchObject({ exiting: 1, exitFailures: 0 });
  // The backstop proves the real exit, though no hint follows it.
  locks.exit(busy.agent);
  await rechecks();
  await until(() => exiting(owner) === 0, "the busy member's real exit is proven");
  expect(op(keeper.lease, GroupOp.GROW, 2)[0]).toBe(page!);
  await retire(keeper);
  end();
});

test("a guest that keeps the exit lock delays a member's reuse but never causes it", async () => {
  const { owner, join, op, stop, retire, end } = group();
  const busy = await join(),
    alive = await join(),
    keeper = await join();
  const [busyPage] = op(busy.lease, GroupOp.GROW, 1);
  const [alivePage] = op(alive.lease, GroupOp.GROW, 1);
  steal(busy.request.lifetime!.exit, true);
  const letAliveGo = steal(alive.request.lifetime!.exit, true);
  stop(busy.lease);
  stop(alive.lease);
  // Releasing the lock of a member whose thread still runs proves nothing.
  letAliveGo();
  await rechecks();
  expect(owner.snapshot()).toMatchObject({ exiting: 2, quarantinedBytes: 2 * PAGE_BYTES });
  // The busy member's thread exits while the guest still holds its exit lock: no hint, but
  // the backstop re-reads the proof.
  locks.exit(busy.agent);
  await rechecks();
  await until(() => exiting(owner) === 1, "the exited member is proven by the backstop");
  expect(op(keeper.lease, GroupOp.GROW, 1)[0]).toBe(busyPage!);
  expect(op(keeper.lease, GroupOp.GROW, 1)[0]).not.toBe(alivePage);
  locks.exit(alive.agent);
  await rechecks();
  await until(() => exiting(owner) === 0, "the other member's real exit is proven");
  await retire(keeper);
  end();
});

test("one stolen anchor leaves the other to prove the exit", async () => {
  const { owner, join, op, stop, retire, end } = group();
  const busy = await join(),
    keeper = await join();
  const { exit, anchors } = busy.request.lifetime!;
  const [page] = op(busy.lease, GroupOp.GROW, 1);
  // The member's request on the stolen anchor is granted once the guest lets go.
  steal(anchors[0]!);
  await until(() => locks.holder(anchors[0]!) === busy.agent, "the member holds that anchor");
  steal(exit);
  stop(busy.lease);
  await settle();
  expect(owner.snapshot()).toMatchObject({ exiting: 1, exitFailures: 0 });
  locks.exit(busy.agent);
  await rechecks();
  await until(() => exiting(owner) === 0, "the other anchor proves the exit");
  expect(op(keeper.lease, GroupOp.GROW, 1)[0]).toBe(page!);
  await retire(keeper);
  end();
});

test("stolen anchors leave the exit unprovable, so its pages are never reused", async () => {
  const { owner, join, op, stop } = group();
  const busy = await join(),
    keeper = await join();
  const { exit, anchors } = busy.request.lifetime!;
  const [page] = op(busy.lease, GroupOp.GROW, 2);
  // The guest takes each anchor and lets go: the member's queued requests are granted, so a
  // drained anchor no longer means anything. It then steals the exit lock too.
  for (const anchor of anchors) steal(anchor);
  await until(
    () => anchors.every((anchor) => locks.holder(anchor) === busy.agent),
    "the member holds both anchors",
  );
  steal(exit);
  stop(busy.lease);
  await until(() => owner.snapshot().exitFailures === 1, "the exit is counted unprovable");
  // Even the member's real exit cannot be told apart now.
  locks.exit(busy.agent);
  await rechecks();
  expect(owner.snapshot()).toMatchObject({
    exiting: 1,
    exitFailures: 1,
    quarantinedBytes: 2 * PAGE_BYTES,
  });
  expect(op(keeper.lease, GroupOp.GROW, 2)[0]).not.toBe(page);
  stop(keeper.lease);
  locks.exit(keeper.agent);
  await until(() => exiting(owner) === 1, "the keeper's exit is proven");
});

/** A guest queues a plain request on each of the member's anchors; returns how to withdraw. */
function queueOnAnchors(request: MemoryGroupMemberRequest): AbortController {
  const withdraw = new AbortController();
  for (const anchor of request.lifetime!.anchors) {
    const queue = () => locks.request(anchor, { signal: withdraw.signal }, () => {});
    void locks.as("guest", queue).catch(() => {});
  }
  return withdraw;
}

test("requests other clients queue on the anchors do not delay the proof", async () => {
  const { owner, join, op, stop, retire, end } = group();
  const busy = await join(),
    keeper = await join();
  const [page] = op(busy.lease, GroupOp.GROW, 1);
  const withdraw = queueOnAnchors(busy.request);
  stop(busy.lease);
  locks.exit(busy.agent);
  await until(() => exiting(owner) === 0, "the exit is proven");
  expect(op(keeper.lease, GroupOp.GROW, 1)[0]).toBe(page!);
  withdraw.abort();
  await retire(keeper);
  end();
});

test("before the client id report, any queued request delays the proof", async () => {
  const { owner, join, op, stop, retire, end } = group();
  const busy = await join(false),
    keeper = await join();
  const [page] = op(busy.lease, GroupOp.GROW, 1);
  const withdraw = queueOnAnchors(busy.request);
  stop(busy.lease);
  locks.exit(busy.agent);
  await Bun.sleep(150);
  expect(exiting(owner)).toBe(1);
  withdraw.abort();
  await rechecks();
  await until(() => exiting(owner) === 0, "the exit is proven once the queues drain");
  expect(op(keeper.lease, GroupOp.GROW, 1)[0]).toBe(page!);
  await retire(keeper);
  end();
});

test("a member's agent runs guest code only once the owner has its client id", async () => {
  const { groups, owner, stop, end } = group();
  const lease = groups.admit(10, "d", owner.handle);
  const { request } = lease.launch();
  const ran = locks.as("agent-acked", () => holdMemberLifetime(request));
  expect(await ran.then(() => identified(owner, lease))).toBe(true);
  request.port.close();
  stop(lease);
  locks.exit("agent-acked");
  await until(() => exiting(owner) === 0, "the exit is proven");
  end();
});

/** A member whose report the owner holds back; `start` runs its agent once its report is held. */
function unacknowledged() {
  const fixture = group();
  const lease = fixture.groups.admit(10, "d", fixture.owner.handle);
  const { request } = lease.launch();
  const { held, deliver } = withholdReports(fixture.owner, lease);
  const start = async (signal?: AbortSignal) => {
    const running = locks.as("agent-late", () => holdMemberLifetime(request, signal));
    // Observed at once, so the case's own rejection is never reported as unhandled.
    const settled = running.then(
      () => "ran",
      (error: unknown) => error,
    );
    await until(() => held.length === 1, "the report reached the owner's port");
    // Wrapped, or awaiting `start` would wait for the agent itself.
    return { settled };
  };
  /** The agent's thread exits; its exit is proven and the group ends. */
  const finish = async () => {
    locks.exit("agent-late");
    await until(() => exiting(fixture.owner) === 0, "the exit is proven");
    fixture.end();
  };
  return { ...fixture, lease, request, held, deliver, start, finish };
}

test("an agent stopped before the owner read its client id never runs guest code", async () => {
  const { lease, held, deliver, stop, start, finish } = unacknowledged();
  const { settled } = await start();
  // Release closes the cells and then the owner's end of the port, as a stopped Worker's is.
  stop(lease);
  deliver(held[0]!);
  expect(String(await settled)).toContain("memory group member was already retired");
  await finish();
});

test("a cancelled startup stops waiting for the owner's acknowledgement", async () => {
  const { lease, stop, start, finish } = unacknowledged();
  const cancel = new AbortController();
  const { settled } = await start(cancel.signal);
  const reason = new Error("startup cancelled");
  cancel.abort(reason);
  expect(await settled).toBe(reason);
  stop(lease);
  await finish();
});

test("an acknowledgement sent before the incarnation was closed starts nothing", async () => {
  const { owner, lease, request, held, deliver, stop, start, finish } = unacknowledged();
  const { settled } = await start();
  // The owner answers while WAIT_CLOSED is still 0, so the poll cannot win. The close lands as
  // the ack handler runs, cancelling the poll and forcing the post-ack read to refuse the start.
  const onAck = request.port.onmessage!;
  let acked = false;
  request.port.onmessage = (event) => {
    acked = true;
    lease.closeParked();
    onAck.call(request.port, event);
  };
  deliver(held[0]!);
  expect(identified(owner, lease)).toBe(true);
  expect(String(await settled)).toContain("memory group member was already retired");
  expect(acked).toBe(true);
  stop(lease);
  await finish();
});

test("a member whose stop failed while a sibling lives stops waiting for its acknowledgement", async () => {
  const { owner, join, op, retire, end, lease, request, held, deliver, start } = unacknowledged();
  const sibling = await join();
  const [page] = op(lease, GroupOp.GROW, 1);
  const { settled } = await start();
  // The native stop failed while siblings stay live: the owner keeps the member retained,
  // leaves WAIT_CLOSED at 0 (no futex cancellation wake), drops its delayed report, and still
  // ends its acknowledgement wait without freeing its pages.
  lease.stopRequested();
  lease.failed();
  deliver(held[0]!);
  expect(Atomics.load(new Int32Array(request.reply), WAIT_CLOSED)).toBe(0);
  expect(identified(owner, lease)).toBe(false);
  expect(String(await settled)).toContain("memory group member was already retired");
  expect(owner.snapshot()).toMatchObject({
    members: 2,
    retained: 1,
    memberPages: 1,
    freeBytes: 0,
    exiting: 0,
    ended: false,
  });
  expect(op(sibling.lease, GroupOp.GROW, 1)[0]).not.toBe(page);
  // A later stop that succeeds still waits for the exit proof before reusing the member's page.
  lease.stopped();
  expect(owner.snapshot()).toMatchObject({
    members: 2,
    retained: 0,
    exiting: 1,
    freeBytes: 0,
  });
  locks.exit("agent-late");
  await until(() => exiting(owner) === 0, "the exit is proven");
  expect(op(sibling.lease, GroupOp.GROW, 1)[0]).toBe(page!);
  await retire(sibling);
  end();
});

test("a member whose stop failed after its acknowledgement was queued still refuses to start", async () => {
  const { owner, join, op, retire, end, lease, request, held, deliver, start } = unacknowledged();
  const sibling = await join();
  const [page] = op(lease, GroupOp.GROW, 1);
  const { settled } = await start();
  const received: unknown[] = [];
  const onAck = request.port.onmessage!;
  request.port.onmessage = (event) => {
    received.push(event.data);
    onAck.call(request.port, event);
  };
  // The owner accepts the lifetime report and queues `identified: true`, then `failed()` runs
  // before the Worker receives it. WAIT_CLOSED stays 0 (no futex cancellation wake), while
  // STARTUP_REVOKED makes the Worker reject the stale acknowledgement with SRCH.
  deliver(held[0]!);
  expect(identified(owner, lease)).toBe(true);
  lease.stopRequested();
  lease.failed();
  const cells = new Int32Array(request.reply);
  expect(Atomics.load(cells, WAIT_CLOSED)).toBe(0);
  expect(Atomics.load(cells, STARTUP_REVOKED)).toBe(1);
  const result = await settled;
  expect(received[0]).toEqual({ identified: true });
  expect(result).toMatchObject({ errno: GroupErrno.SRCH });
  expect(String(result)).toContain("memory group member was already retired");
  expect(owner.snapshot()).toMatchObject({
    members: 2,
    retained: 1,
    memberPages: 1,
    freeBytes: 0,
    exiting: 0,
    ended: false,
  });
  expect(op(sibling.lease, GroupOp.GROW, 1)[0]).not.toBe(page);
  lease.stopped();
  locks.exit("agent-late");
  await until(() => exiting(owner) === 0, "the exit is proven");
  expect(op(sibling.lease, GroupOp.GROW, 1)[0]).toBe(page!);
  await retire(sibling);
  end();
});

test("cancelling an acknowledgement wait ignores a tampered AbortSignal.prototype.reason getter", async () => {
  const { lease, stop, start, finish } = unacknowledged();
  const controller = new AbortController();
  const { settled } = await start(controller.signal);
  const originalReason = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "reason")!;
  let tamperedCalls = 0;
  Object.defineProperty(AbortSignal.prototype, "reason", {
    configurable: true,
    get() {
      tamperedCalls++;
      throw new Error("tampered reason getter");
    },
  });
  try {
    controller.abort(new Error("cancelled startup"));
    expect(String(await settled)).toContain("cancelled startup");
    expect(tamperedCalls).toBe(0);
  } finally {
    Object.defineProperty(AbortSignal.prototype, "reason", originalReason);
    stop(lease);
    await finish();
  }
});

test("an incarnation retired before its Worker ran never runs, though its exit lock is free", async () => {
  const { groups, owner } = group();
  const quiet = groups.admit(10, "d", owner.handle);
  const { request } = quiet.launch();
  request.port.close();
  const { exit, anchors } = request.lifetime!;
  // Nothing is queued on its anchors, so its exit is proven at once and the owner lets go of
  // every lock. A guest can take and drop the exit lock as it likes.
  quiet.stopRequested();
  quiet.stopped();
  await until(() => exiting(owner) === 0, "the quiet member is proven");
  for (const name of anchors.concat(exit)) expect(locks.holder(name)).toBeUndefined();
  steal(exit);
  await settle();
  expect(locks.holder(exit)).toBeUndefined();
  // Its Worker, arriving late, takes every lock, reads the closed cell and refuses to run.
  const late = locks.as("late", () => holdMemberLifetime(request));
  await expect(late).rejects.toThrow("memory group member was already retired");
  await until(() => locks.entries("late") === 0, "the late agent lets go of every lock");
});

test("a proof checks only anchors held both before and after its snapshot", async () => {
  const { owner, join, op, stop, retire, end } = group();
  const busy = await join(),
    keeper = await join();
  const { exit, anchors } = busy.request.lifetime!;
  const [page] = op(busy.lease, GroupOp.GROW, 1);
  stop(busy.lease);
  // While the owner's query is in flight, a guest steals an anchor and lets go, so the live
  // member's queued request on it is granted before the snapshot is taken.
  locks.beforeSnapshot = async () => {
    steal(anchors[0]!);
    await until(() => locks.holder(anchors[0]!) === busy.agent, "the member holds that anchor");
  };
  steal(exit);
  await until(() => locks.beforeSnapshot === undefined, "the owner checked its proof");
  await settle();
  expect(owner.snapshot()).toMatchObject({ exiting: 1, exitFailures: 0 });
  expect(op(keeper.lease, GroupOp.GROW, 1)[0]).not.toBe(page);
  locks.exit(busy.agent);
  await rechecks();
  await until(() => exiting(owner) === 0, "the other anchor proves the real exit");
  expect(op(keeper.lease, GroupOp.GROW, 1)[0]).toBe(page!);
  await retire(keeper);
  end();
});

test("anchors the owner could not take leave the member's pages withheld", async () => {
  const { owner, groups, op, stop } = group();
  locks.refuse = (name) => name.includes("-anchor-");
  const lease = groups.admit(10, "d", owner.handle);
  const { request } = lease.launch();
  locks.refuse = () => false;
  // The arm went out with the launch; the member still runs, but nothing can prove its exit.
  const agent = await startAgent(request, withholdReports(owner, lease).held);
  const [page] = op(lease, GroupOp.GROW, 1);
  stop(lease);
  expect(owner.snapshot()).toMatchObject({ exiting: 1, exitFailures: 1 });
  locks.exit(agent);
  await rechecks();
  expect(owner.snapshot()).toMatchObject({ exiting: 1, quarantinedBytes: PAGE_BYTES });
  expect(page).toBeGreaterThan(0);
});

test("an exit whose anchors are stolen before it is proven is never reused", async () => {
  const { owner, join, op, stop } = group();
  const busy = await join(),
    keeper = await join();
  const { exit, anchors } = busy.request.lifetime!;
  const [page] = op(busy.lease, GroupOp.GROW, 1);
  // A guest keeps the exit lock, so only the backstop could prove the exit.
  steal(exit, true);
  stop(busy.lease);
  locks.exit(busy.agent);
  // The thread is gone, but the guest takes both anchors before the backstop runs.
  for (const anchor of anchors) steal(anchor);
  await until(() => owner.snapshot().exitFailures === 1, "the exit is counted unprovable");
  await rechecks();
  expect(owner.snapshot()).toMatchObject({ exiting: 1, quarantinedBytes: PAGE_BYTES });
  expect(op(keeper.lease, GroupOp.GROW, 1)[0]).not.toBe(page);
});

test("repeated forged hints keep the owner's lock state and checks bounded", async () => {
  const { owner, join, stop, retire, end } = group();
  const busy = await join(),
    keeper = await join();
  const { exit } = busy.request.lifetime!;
  const queries = locks.queries;
  stop(busy.lease);
  const page = locks.entries("page");
  for (let round = 0; round < 50; round++) {
    steal(exit);
    await Bun.sleep(1);
  }
  await settle();
  // The owner holds or requests at most its two anchors and the exit lock per member.
  expect(locks.entries("page")).toBeLessThanOrEqual(page);
  expect(recheckClock.pending).toBe(1);
  expect(recheckClock.delays.every((ms) => ms === RECHECK_MS)).toBe(true);
  await rechecks();
  // One check for the first grant, which the owner then keeps until the next steal, and one
  // backstop timer however many hints came. Each check is one query, and one backstop tick ran.
  expect(locks.queries - queries).toBeGreaterThanOrEqual(2);
  expect(locks.queries - queries).toBeLessThanOrEqual(3);
  expect(recheckClock.pending).toBe(1);
  expect(exiting(owner)).toBe(1);
  locks.exit(busy.agent);
  await rechecks();
  await until(() => exiting(owner) === 0, "the real exit is proven");
  await retire(keeper);
  end();
  // The leader never ran, so its own proof needs one query.
  await until(() => owner.snapshot().ended && exiting(owner) === 0, "the leader is proven");
  const done = locks.queries;
  expect(recheckClock.pending).toBe(0);
  await rechecks();
  expect(locks.queries).toBe(done);
  expect(locks.entries("page")).toBe(0);
});

test("a worker whose anchor request the lock manager refuses never runs", async () => {
  const { groups, owner, op, stop } = group();
  const lease = groups.admit(10, "d", owner.handle);
  const { request } = lease.launch();
  request.port.close();
  const { anchors } = request.lifetime!;
  // The owner holds both anchors; the manager refuses the worker's request on one of them.
  locks.refuse = (name) => name === anchors[0];
  const start = locks.as("refused", () => holdMemberLifetime(request));
  await expect(start).rejects.toThrow("refused a lifetime anchor request");
  locks.refuse = () => false;
  await until(() => locks.entries("refused") === 0, "the worker lets go of every lock");
  // It never ran guest code, so the owner may reuse at once what the member was given.
  const [page] = op(lease, GroupOp.GROW, 1);
  stop(lease);
  await until(() => exiting(owner) === 0, "the exit is proven");
  expect(page).toBeGreaterThan(0);
});

test("a rejected proof query is retried by the backstop", async () => {
  const { owner, join, op, stop, retire, end } = group();
  const busy = await join(),
    keeper = await join();
  const [page] = op(busy.lease, GroupOp.GROW, 1);
  // A guest keeps the exit lock, so only the backstop checks; its first query is rejected.
  steal(busy.request.lifetime!.exit, true);
  stop(busy.lease);
  locks.exit(busy.agent);
  locks.queryFailures = 1;
  await rechecks();
  expect(exiting(owner)).toBe(1);
  expect(owner.snapshot().exitFailures).toBe(0);
  await rechecks();
  await until(() => exiting(owner) === 0, "the second backstop check proves the exit", 12_000);
  expect(owner.snapshot()).toMatchObject({ exitFailures: 0, quarantinedBytes: 0 });
  expect(op(keeper.lease, GroupOp.GROW, 1)[0]).toBe(page!);
  await retire(keeper);
  end();
});

test("proof queries that keep failing count the exit unprovable and keep its pages", async () => {
  const { owner, join, op, stop } = group();
  const busy = await join(),
    keeper = await join();
  const [page] = op(busy.lease, GroupOp.GROW, 1);
  steal(busy.request.lifetime!.exit, true);
  stop(busy.lease);
  locks.exit(busy.agent);
  locks.queryFailures = Infinity;
  // Only the backstop checks, one query each; the exit counts on exactly the third rejection.
  const queries = locks.queries;
  for (const rejected of [1, 2]) {
    await rechecks();
    expect(locks.queries - queries).toBe(rejected);
    expect(owner.snapshot().exitFailures).toBe(0);
  }
  await rechecks();
  expect(locks.queries - queries).toBe(3);
  expect(owner.snapshot().exitFailures).toBe(1);
  expect(recheckClock.pending).toBe(0);
  locks.queryFailures = 0;
  await rechecks();
  expect(owner.snapshot()).toMatchObject({ exiting: 1, quarantinedBytes: PAGE_BYTES });
  expect(op(keeper.lease, GroupOp.GROW, 1)[0]).not.toBe(page);
});

/** A bounded-mode source: one fixed backing, recording what is retired and how. */
function fixedSource() {
  const retired: { exposed: boolean }[] = [];
  const source: GroupMemorySource = {
    control: (length) => new SharedArrayBuffer(length),
    create: () => ({
      kind: "fixed",
      memory: new WebAssembly.Memory({ initial: 16, maximum: 16, shared: true }),
      pages: 16 as WasmPages,
      exposed: false,
    }),
    retire: (backing) => retired.push({ exposed: backing.exposed }),
    expose: (backing) => {
      backing.exposed = true;
    },
    failed() {},
  };
  const sizing = {
    groupShape: () => ({ kind: "fixed", pages: 16 }),
  } as unknown as ReservationSizing;
  const groups = new MemoryGroups({ stackBytes: 64 * 1024, maximumPages: 16 }, source, sizing);
  return { groups, retired };
}

/**
 * An ended group still holding its whole 16-page fixed backing for an unproven exit. Its
 * budget charge was returned, so it reports no committed or free bytes.
 */
const draining = {
  ended: true,
  members: 0,
  exiting: 1,
  quarantinedBytes: 16 * PAGE_BYTES,
  committedBytes: 0,
  freeBytes: 0,
};

/** The group's only member, launched and running. */
async function soleMember(groups: MemoryGroups) {
  const only = groups.admit(1, "d", "new");
  const { request } = only.launch();
  const { held } = withholdReports(groups.owner(only.group)!, only);
  return { only, agent: await startAgent(request, held) };
}

test("the last exit proof releases a drained group without any snapshot() call", async () => {
  const { groups, retired } = fixedSource();
  const { only, agent } = await soleMember(groups);
  only.stopRequested();
  only.stopped();
  // Private on purpose: production may never call snapshot(), so nothing may depend on it.
  const held = Reflect.get(groups, "draining") as Set<unknown>;
  expect(held.size).toBe(1);
  locks.exit(agent);
  await until(() => held.size === 0, "the drained group is released");
  expect(retired).toEqual([{ exposed: false }]);
});

test("a group whose last member stops busy returns its fixed backing once the exit is proven", async () => {
  const { groups, retired } = fixedSource();
  const { only, agent } = await soleMember(groups);
  expect(groups.owner(only.group)!.request(only, GroupOp.GROW, 1)[0]).toBeGreaterThan(0);
  only.stopRequested();
  only.stopped();
  expect(groups.snapshot()).toMatchObject([draining]);
  await settle();
  expect(retired).toEqual([]);
  locks.exit(agent);
  await until(() => retired.length === 1, "the fixed backing is retired");
  expect(retired).toEqual([{ exposed: false }]);
  expect(groups.snapshot()).toEqual([]);
});

test("a group whose last member never proves its exit keeps reporting its held backing", async () => {
  const { groups, retired } = fixedSource();
  const { only, agent } = await soleMember(groups);
  try {
    only.stopRequested();
    only.stopped();
    await rechecks();
    expect(groups.snapshot()).toMatchObject([{ ...draining, exitFailures: 0 }]);
    expect(retired).toEqual([]);
  } finally {
    // The owner re-checks until the exit is proven, so the case ends only once it is.
    locks.exit(agent);
    await until(() => retired.length === 1, "the backing retires with the exit's proof");
  }
});

test("teardown waits out an exit whose owner lost the exit lock it held", async () => {
  const { owner, join, op, stop } = group();
  const busy = await join();
  op(busy.lease, GroupOp.GROW, 1);
  const { exit } = busy.request.lifetime!;
  stop(busy.lease);
  // A guest takes the exit lock from the agent and lets it go, so the owner is granted it.
  steal(exit);
  await until(() => locks.holder(exit) === "page", "the owner holds the exit lock");
  // A second guest takes it from the owner, which then holds no exit lock but still waits.
  steal(exit);
  await until(() => locks.holder(exit) === undefined, "the owner lost the exit lock");
  expect(exiting(owner)).toBe(1);
  await settleExitWaits();
  expect(pendingExitWaits()).toEqual([]);
  expect(exiting(owner)).toBe(0);
});

test("a refused exit-lock request is counted and keeps its pages withheld", async () => {
  const { owner, join, op, stop } = group();
  const busy = await join();
  op(busy.lease, GroupOp.GROW, 1);
  const { exit } = busy.request.lifetime!;
  locks.refuse = (name) => name === exit;
  stop(busy.lease);
  await until(() => owner.snapshot().exitFailures === 1, "the refusal is counted");
  locks.exit(busy.agent);
  await settle();
  expect(owner.snapshot()).toMatchObject({
    exiting: 1,
    exitFailures: 1,
    quarantinedBytes: PAGE_BYTES,
  });
});

test("without a lock manager the owner issues no lifetime locks and reuses at stop", () => {
  Reflect.deleteProperty(globalThis.navigator, "locks");
  const groups = new MemoryGroups({ stackBytes: 64 * 1024, maximumPages: 16 });
  const leader = groups.admit(1, "d", "new");
  leader.launch().request.port.close();
  const owner = groups.owner(leader.group)!;
  const join = (pid: number) => {
    const lease = groups.admit(pid, "d", leader.group);
    const { request } = lease.launch();
    request.port.close();
    return { lease, request };
  };
  const busy = join(2),
    keeper = join(3);
  expect(busy.request.lifetime).toBeUndefined();
  const [page] = owner.request(busy.lease, GroupOp.GROW, 1);
  busy.lease.stopRequested();
  busy.lease.stopped();
  expect(owner.snapshot()).toMatchObject({ exiting: 0, quarantinedBytes: 0 });
  expect(owner.request(keeper.lease, GroupOp.GROW, 1)[0]).toBe(page!);
});

const counts = { fixedBuffer: true, sharedMemory: true, privateMemory: true };
const boundedPlatform = declareSharedMemoryPlatform({
  kind: "bounded",
  budgetBytes: bytes(256 * 1024 ** 2),
  counts,
});
const unboundedPlatform = declareSharedMemoryPlatform({ kind: "unbounded" });

/** Groups on a real page ledger whose finalization receipts arrive only through `collect`. */
function ledgerGroups(platform: SharedMemoryPlatform = boundedPlatform) {
  const receipts = new Map<object, number[]>();
  let deliver: (id: number) => void = () => {};
  const ledger = new SharedMemoryLedger(platform, undefined, (receive) => {
    deliver = receive;
    return {
      register: (target, id) => void receipts.set(target, (receipts.get(target) ?? []).concat(id)),
    };
  });
  const runtime = ledger.openRuntime(platform);
  const groups = new MemoryGroups(
    { stackBytes: 64 * 1024, maximumPages: 16 },
    runtime.groups,
    runtime.sizing,
  );
  const collect = (target: object) => {
    for (const id of receipts.get(target) ?? []) deliver(id);
  };
  /** Group backing the ledger still charges, as a later runtime on the page sees it. */
  const groupCharges = () =>
    ledger
      .openRuntime(platform)
      .snapshot()
      .holders.filter((holder) => holder.label === "memory-group")
      .map((holder) => holder.state);
  /**
   * Every charge the ledger still holds, by label, as a later runtime on the page sees it.
   * Control buffers always wait for their receipts, so they are left out.
   */
  const charges = () =>
    ledger
      .openRuntime(platform)
      .snapshot()
      .holders.map((holder) => holder.label)
      .filter((label) => label !== "control")
      .toSorted();
  /** Launches a member whose agent holds its lifetime locks, then closes its port. */
  const launch = async (lease: MemberLease) => {
    const { request } = lease.launch();
    const agent = await startAgent(request);
    request.port.close();
    return { request, agent };
  };
  /** Lets a stopped member's thread exit and waits until no group is left draining. */
  const proveExit = async (agent: string) => {
    locks.exit(agent);
    await until(() => groups.snapshot().length === 0, "the member's exit is proven");
  };
  return { runtime, groups, collect, groupCharges, charges, launch, proveExit };
}

test("a reservation aborted before launch leaves its group's backing and the runtime refundable", () => {
  const { runtime, groups, charges } = ledgerGroups();
  runtime.buffer("filesystem-slot-table", { kind: "fixed-buffer", length: bytes(PAGE_BYTES) });
  const lane = runtime.buffer("filesystem-root", {
    kind: "fixed-buffer",
    length: bytes(PAGE_BYTES),
  });
  // A spawn that fails between the group reservation and its Worker: nothing mapped the backing.
  groups.admit(1, "d", "new").abort();
  expect(groups.snapshot()).toEqual([]);
  runtime.dispose();
  expect(charges()).toEqual([]);
  expect(lane.byteLength).toBe(PAGE_BYTES);
});

test("a group whose member stop failed keeps every lane and slot table charged through disposal", () => {
  const { runtime, groups, charges } = ledgerGroups();
  runtime.buffer("filesystem-slot-table", { kind: "fixed-buffer", length: bytes(PAGE_BYTES) });
  runtime.buffer("filesystem-root", { kind: "fixed-buffer", length: bytes(PAGE_BYTES) });
  const only = groups.admit(1, "d", "new");
  only.launch().request.port.close();
  // Its Worker's terminate threw: the group's backing is debt, and that Worker may map anything.
  only.failed();
  runtime.dispose();
  expect(charges()).toEqual(["filesystem-root", "filesystem-slot-table", "memory-group"]);
});

for (const proven of [true, false])
  test(`disposal ${proven ? "returns" : "keeps"} an idle group's backing when its member ${proven ? "proved" : "never proved"} its exit`, async () => {
    const { runtime, groups, groupCharges, launch, proveExit } = ledgerGroups();
    const only = groups.admit(1, "d", "new");
    const { request, agent } = await launch(only);
    // Parked in a closed wait: its pages are reusable, but its Worker may still map them.
    if (!proven) Atomics.store(new Int32Array(request.reply), WAIT_EPOCH, 1);
    only.stopRequested();
    only.stopped();
    if (proven) await proveExit(agent);
    expect(groups.snapshot()).toEqual([]);
    runtime.dispose();
    expect(groupCharges()).toEqual(proven ? [] : ["awaiting-collection"]);
  });

test("a pooled backing a parked member mapped stays unrefundable after a later group proves its exits", async () => {
  const { runtime, groups, groupCharges, launch, proveExit } = ledgerGroups();
  const parked = groups.admit(1, "d", "new");
  const first = (await launch(parked)).request;
  Atomics.store(new Int32Array(first.reply), WAIT_EPOCH, 1);
  parked.stopRequested();
  parked.stopped();
  const later = groups.admit(2, "d", "new");
  const second = await launch(later);
  expect(second.request.memory).toBe(first.memory);
  later.stopRequested();
  later.stopped();
  await proveExit(second.agent);
  runtime.dispose();
  expect(groupCharges()).toEqual(["awaiting-collection"]);
});

test("a buffer handed out by a draining group keeps its charge after the memory is collected", async () => {
  const { runtime, groups, collect, groupCharges, launch, proveExit } = ledgerGroups();
  const only = groups.admit(1, "d", "new");
  const { request, agent } = await launch(only);
  const handed = only.group.buffer();
  only.stopRequested();
  only.stopped();
  // Draining: the exit is unproven when the runtime goes away.
  runtime.dispose();
  await proveExit(agent);
  collect(request.memory);
  expect(groupCharges()).toEqual(["awaiting-collection"]);
  collect(handed);
  expect(groupCharges()).toEqual([]);
});

test("a growable group's pre-growth buffer keeps its charge after the grown one is collected", async () => {
  const { runtime, groups, collect, groupCharges, launch, proveExit } =
    ledgerGroups(unboundedPlatform);
  const only = groups.admit(1, "d", "new");
  const { request, agent } = await launch(only);
  const before = only.group.buffer();
  expect(groups.owner(only.group)!.request(only, GroupOp.GROW, 4)[0]).toBeGreaterThan(0);
  const after = only.group.buffer();
  expect(after).not.toBe(before);
  only.stopRequested();
  only.stopped();
  await proveExit(agent);
  runtime.dispose();
  collect(request.memory);
  collect(after);
  expect(groupCharges()).toEqual(["awaiting-collection"]);
  collect(before);
  expect(groupCharges()).toEqual([]);
});

// The process owner and the filesystem kernel wait on their Worker's lifetime for its whole
// life, with the backstop deferred until a stop is requested or a grant hints at an exit.
async function longLived() {
  const anchors = new LifetimeAnchors(locks, "waffle-test-worker");
  const client = await locks.as("worker", () => holdLifetimeArm(anchors.arm, () => false));
  if (!client) throw new Error("The Worker did not hold its lifetime");
  anchors.identify(client);
  const outcome: { exited?: boolean } = {};
  anchors.awaitExit(
    () => (outcome.exited = true),
    () => (outcome.exited = false),
    false,
  );
  return { anchors, outcome };
}

/** A same-origin script takes the exit lock and keeps it, so no grant reaches the page. */
function keepExitLock(anchors: LifetimeAnchors): void {
  void locks.as("guest", () =>
    locks.request(anchors.arm.exit, { steal: true }, () => new Promise(() => {})),
  );
}

test("a live Worker's wait reads no proof until its stop is requested", async () => {
  const { anchors, outcome } = await longLived();
  const queries = locks.queries;
  expect(recheckClock.pending).toBe(0);
  await rechecks();
  expect(locks.queries).toBe(queries);

  keepExitLock(anchors);
  locks.exit("worker");
  anchors.expectExit();
  expect(recheckClock.pending).toBe(1);
  await rechecks();
  await until(() => outcome.exited !== undefined, "the backstop proves the exit");
  expect(outcome.exited).toBe(true);
  expect(recheckClock.pending).toBe(0);
});

test("a grant whose check finds the Worker still live keeps re-reading the proof", async () => {
  const { anchors, outcome } = await longLived();
  // A forged hint: the page is granted the exit lock while the Worker still queues on its anchors.
  await locks.as("guest", () => locks.request(anchors.arm.exit, { steal: true }, () => {}));
  await until(() => locks.holder(anchors.arm.exit) === "page", "the page holds the exit lock");
  const queries = locks.queries;
  expect(recheckClock.pending).toBe(1);
  await rechecks();
  expect(locks.queries).toBeGreaterThan(queries);
  expect(outcome.exited).toBeUndefined();

  // The page keeps the exit lock, so the Worker's later exit sends no grant.
  locks.exit("worker");
  await rechecks();
  await until(() => outcome.exited !== undefined, "the backstop proves the exit");
  expect(outcome.exited).toBe(true);
  expect(recheckClock.pending).toBe(0);
});

test("the production RECHECK_MS backstop timer proves an exit without a grant", async () => {
  restoreRecheckClock?.();
  restoreRecheckClock = undefined;
  expect(RECHECK_MS).toBe(2000);
  const { anchors, outcome } = await longLived();
  keepExitLock(anchors);
  locks.exit("worker");
  anchors.expectExit();
  await until(() => outcome.exited !== undefined, "the real backstop timer proves the exit");
  expect(outcome.exited).toBe(true);
});

// A root admission that fails after launch() never posts the request, so no agent can ever hold
// its locks. Its rollback must not wait for an exit proof: on Node no thread would report one.
test("a launched request that never left the page is reclaimed without an exit wait", () => {
  const groups = new MemoryGroups({ stackBytes: 64 * 1024, maximumPages: 16 });
  const stoppedLease = groups.admit(1, "d", "new");
  stoppedLease.launch().request.port.close();
  stoppedLease.stopped();
  expect(groups.snapshot()).toMatchObject([{ ended: true, exiting: 1 }]);

  const lease = groups.admit(2, "d", "new");
  const { request } = lease.launch();
  request.port.close();
  const queries = locks.queries;
  lease.unpublished();
  expect(locks.queries).toBe(queries);
  expect(groups.snapshot().filter((snapshot) => snapshot.id === lease.group.id)).toEqual([]);
  expect(groups.unended()).toBe(0);
});
