import { MemoryGroups, type MemberLease, type MemoryGroupOwner } from "../group/state.ts";
import {
  GroupOp,
  PAGE_BYTES,
  WAIT_EPOCH,
  type MemoryGroupMemberRequest,
} from "../group/protocol.ts";
import { RECHECK_MS, useLifetimeRecheckClock, type LifetimeArm } from "../core/lifetime.ts";
import { lockAttacker, type LockAttacker } from "./fixtures/lock-attacker.ts";
import { runningMemberModule } from "./fixtures/running-member-wasm.ts";
import type { RunningMemberRequest } from "./fixtures/running-member-worker.ts";

/**
 * When the owner releases a terminated member, relative to `worker.terminate()`: `sync` is
 * tighter than production, `microtask` is close to the broker's terminateWorker -> await ->
 * stopped() path (a few microtasks), and `task` waits one macrotask.
 */
type ReleaseTiming = "sync" | "microtask" | "task";
const timings: readonly ReleaseTiming[] = ["sync", "microtask", "task"];

export interface RunningMemberOptions {
  readonly repetitions: number;
  /** Chunk size of the terminated member and of each keeper grow. */
  readonly pages: number;
  /** Tight scan of the reused chunk right after the owner's zero-fill. */
  readonly scanMs: number;
  /** The terminated thread counts as still running if its heartbeat moves within this long. */
  readonly quietMs: number;
  /** Hang cap while waiting for the owner to prove a busy member's exit. */
  readonly proofCapMs: number;
  /**
   * The guest calls a checkpoint each pass and returns once it reports a stop. The page sets
   * it, waits for the worker to report that the guest left, then calls terminate(), in the
   * broker's order. Calling terminate() right after the stop instead crashed WebKit's page in
   * every stressed run at 4-page chunks (plans/group-futex-retirement.md, gap 1).
   */
  readonly polling?: boolean;
  /**
   * A same-origin guest Worker that finds the busy member's locks with `query()` and acts on them
   * while the member runs. `steal-exit` steals the exit lock and lets go at once; `hold-exit`
   * keeps it until just after the owner released the member; `steal-one-anchor` steals one
   * anchor. `queue-anchors` queues on both anchors before the member's Worker starts and stays,
   * so nothing on the page yields between the guest reporting that it runs and its stop: an
   * owner that let the guest run before it had the agent's client id would count the attacker's
   * requests as the agent's and never prove the exit. None of these may change the outcome.
   * `steal-anchors` steals both anchors and then the exit lock, which leaves the exit unprovable
   * for good.
   */
  readonly attack?: Attack;
}
export type Attack =
  | "steal-exit"
  | "hold-exit"
  | "queue-anchors"
  | "steal-one-anchor"
  | "steal-anchors";

interface BusyRepetition {
  readonly timing: ReleaseTiming;
  /** The keeper got the terminated member's chunk before its exit was proven. */
  readonly reusedBeforeProof: boolean;
  /** The owner reported the chunk as quarantined right after release. */
  readonly quarantined: boolean;
  /** The group's memory grew after terminate(), which `commitSpare` exists to rule out. */
  readonly grewAfterTerminate: boolean;
  /** Owner proved exit (acquired the exit lock), ms after terminate(); absent by the cap. */
  readonly provenMs?: number;
  /** After proof the keeper got the chunk back. */
  readonly reusedAfterProof: boolean;
  /** First non-zero word in the reused chunk after its zero-fill, ms after terminate(). */
  readonly hitAtMs?: number;
  /** The heartbeat still moved at the end of the repetition. */
  readonly running: boolean;
  /** Lock names the attacking guest took; one per order when it found its target. */
  readonly attacked: number;
  /** The owner counted the exit as never provable. */
  readonly unprovable: boolean;
}

interface ParkedRepetition {
  readonly timing: ReleaseTiming;
  /** The keeper got the parked member's chunk at once, with no exit proof. */
  readonly reusedAtOnce: boolean;
  readonly hitAtMs?: number;
}

const WORDS_PER_PAGE = PAGE_BYTES / 4;
/** An anchor, the terminated member and a keeper. */
const MEMBER_SLOTS = 3;
const now = () => performance.now();
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Coarsened `performance.now()` and timer clamping can read a timer as firing slightly early. */
const CLOCK_SLACK_MS = 5;

/**
 * Watches one member's own exit proof, never an earlier repetition's: a terminated WebKit guest
 * keeps running, so its owner keeps re-checking it. `backstop(since)` resolves once a re-check
 * that started at least `RECHECK_MS` after `since` (the check time alone triggers) has finished,
 * or the proof is over because it was proven or lost. `restore` puts the page's clock back.
 */
function watchProof(owner: MemoryGroupOwner, lease: MemberLease, arm: LifetimeArm) {
  const member = (Reflect.get(owner, "members") as object[])[lease.index]!;
  const lifetime = Reflect.get(member, "lifetime") as object;
  const finished: number[] = [];
  // Every lifetime on the page re-checks through this clock; only this member's counts.
  const restore = useLifetimeRecheckClock(navigator.locks, {
    schedule(run, ms, scheduled) {
      const timer = setTimeout(async () => {
        const startedAt = now();
        await run();
        if (scheduled.exit === arm.exit) finished.push(startedAt);
      }, ms);
      return () => clearTimeout(timer);
    },
  });
  const backstop = async (since: number): Promise<void> => {
    const cap = now() + 10_000;
    const done = () =>
      Reflect.get(lifetime, "over") === true ||
      finished.some((startedAt) => startedAt >= since + RECHECK_MS - CLOCK_SLACK_MS);
    while (!done()) {
      if (now() > cap) throw new Error("the owner never re-checked the unproven exit");
      await pause(5);
    }
  };
  return { backstop, restore };
}

function nonZero(view: Int32Array): boolean {
  for (let index = 0; index < view.length; index++) if (view[index] !== 0) return true;
  return false;
}

/** Tight synchronous scan, as a sibling that starts using its new pages at once would see. */
function scan(view: Int32Array, start: number, ms: number): number | undefined {
  const until = now() + ms;
  while (now() < until) if (nonZero(view)) return now() - start;
  return undefined;
}

/** Scans tightly, then once more after the guest had `quietMs` of page idle time to write. */
async function reusedHit(view: Int32Array, start: number, options: RunningMemberOptions) {
  const hit = scan(view, start, options.scanMs);
  if (hit !== undefined) return hit;
  await pause(options.quietMs);
  return nonZero(view) ? now() - start : undefined;
}

async function releaseAfter(timing: ReleaseTiming): Promise<void> {
  if (timing === "microtask") for (let step = 0; step < 4; step++) await Promise.resolve();
  if (timing === "task") await pause(0);
}

function tryGrow(owner: MemoryGroupOwner, lease: MemberLease, pages: number): number {
  return owner.request(lease, GroupOp.GROW, pages)[0] ?? -1;
}

function grow(owner: MemoryGroupOwner, lease: MemberLease, pages: number): number {
  const page = tryGrow(owner, lease, pages);
  if (page <= 0) throw new Error(`group grow failed: ${page}`);
  return page;
}

function startWorker(request: RunningMemberRequest, transfer: Transferable[] = []) {
  const worker = new Worker("/worker.js", { type: "module" });
  const left = Promise.withResolvers<void>();
  const running = new Promise<void>((resolve, reject) => {
    worker.onmessage = ({ data }) => {
      if (data.event === "left") left.resolve();
      else if (data.event === "running") resolve();
      else reject(new Error(String(data.event)));
    };
    worker.onerror = (event) => reject(new Error(event.message));
  });
  worker.postMessage(request, transfer);
  return { worker, running, left: left.promise };
}

/**
 * The broker's stop order (browser/process-broker.ts, terminateWorker): after the stop, wait
 * up to 1 s for the worker to report that its guest left, then terminate().
 */
async function guestLeft(left: Promise<void>): Promise<void> {
  await Promise.race([left, pause(1000)]);
}

/** Busy-waits until the guest's heartbeat moved twice: it is executing its loop, not booting. */
function awaitBeats(beat: Int32Array): void {
  const until = now() + 10_000;
  while (Atomics.load(beat, 0) < 2)
    if (now() > until) throw new Error("timed out waiting for the busy member's heartbeat");
}

/** Yields until the member published its futex wait record (odd epoch). */
async function awaitParked(reply: SharedArrayBuffer): Promise<void> {
  const cells = new Int32Array(reply);
  const until = now() + 10_000;
  while ((Atomics.load(cells, WAIT_EPOCH) & 1) === 0) {
    if (now() > until) throw new Error("timed out waiting for the member to park");
    await pause(1);
  }
  // The record is published just before the native wait; let the thread enter it.
  await pause(20);
}

/**
 * One group per repetition: an anchor keeps it alive, the terminated member works on its
 * chunk, and a keeper grows. The group has room for one spare chunk, so a correct owner can
 * serve the keeper without reusing the terminated member's chunk. The busy case commits that
 * chunk before its worker starts.
 */
class Repeat {
  private readonly groups: MemoryGroups;
  private readonly anchor: MemberLease;
  readonly owner: MemoryGroupOwner;
  readonly memory: WebAssembly.Memory;
  private pid = 2;

  constructor(pages: number) {
    // WebKit reserves the declared maximum up front, so keep it small.
    this.groups = new MemoryGroups({ maximumPages: 1 + 2 * pages, members: MEMBER_SLOTS });
    this.anchor = this.groups.admit(1, "running-member", "new");
    const launched = this.anchor.launch();
    launched.request.port.close();
    this.memory = launched.request.memory;
    this.owner = this.groups.owner(this.anchor.group)!;
  }

  admit() {
    const lease = this.groups.admit(this.pid++, "running-member", this.anchor.group);
    const { request, transfer } = lease.launch();
    let sent = false;
    return {
      lease,
      request,
      /** Hands the request port to a worker; the page then must not close it. */
      send(): { request: MemoryGroupMemberRequest; transfer: Transferable[] } {
        sent = true;
        return { request, transfer };
      },
      grow: (pages: number) => grow(this.owner, lease, pages),
      close() {
        if (!sent) request.port.close();
        lease.stopRequested();
        lease.stopped();
      },
    };
  }

  /**
   * Leaves `pages` committed and free, so a later grow is served from them without
   * `memory.grow`: the anchor creates a page-aligned region and detaches it, which returns its
   * pages at once and takes no lease, so no exit lock. WebKit before 327337@main segfaults when
   * a shared memory grows while a terminated worker's heap is being destroyed
   * (https://bugs.webkit.org/show_bug.cgi?id=330591).
   */
  commitSpare(pages: number): void {
    const bytes = pages * PAGE_BYTES;
    const [created, handle] = this.owner.request(this.anchor, GroupOp.CREATE, bytes, PAGE_BYTES);
    if (created !== 0) throw new Error(`spare region create failed: ${created}`);
    const [detached] = this.owner.request(this.anchor, GroupOp.DETACH, handle);
    if (detached !== 0) throw new Error(`spare region detach failed: ${detached}`);
  }

  exiting() {
    const { exiting, quarantinedBytes } = this.owner.snapshot();
    return { exiting, quarantinedBytes };
  }

  /** Yields until the owner reports no unproven exit, or the cap runs out. */
  async proven(start: number, capMs: number): Promise<number | undefined> {
    while (this.exiting().exiting) {
      if (now() - start > capMs) return undefined;
      await pause(1);
    }
    return now() - start;
  }

  /**
   * Yields until no more than `unproven` exits wait for proof. The idle anchor and keeper are
   * proven within a few milliseconds, after one lock query each.
   */
  async settled(unproven: number): Promise<void> {
    const until = now() + 10_000;
    while (this.groups.snapshot().some((group) => group.exiting > unproven)) {
      if (now() > until) throw new Error("the owner did not prove the idle members' exits");
      await pause(1);
    }
  }

  end(): void {
    this.anchor.stopRequested();
    this.anchor.stopped();
    // An unproven busy exit leaves the ended group in the snapshot, draining; nothing live.
    if (this.groups.snapshot().some((group) => !group.ended))
      throw new Error("memory group still live after its run");
  }
}

function lifetimeOf(request: MemoryGroupMemberRequest): LifetimeArm {
  if (request.lifetime === undefined) throw new Error("the owner issued no lifetime locks");
  return request.lifetime;
}

/** Takes the member's locks while it runs; returns how to finish once the owner released it. */
async function attackMember(guest: LockAttacker, attack: Attack) {
  const done = { finish() {} };
  if (attack === "steal-exit") return { ...done, taken: await guest.order("steal", "exit") };
  if (attack === "queue-anchors") return { ...done, taken: await guest.order("queue", "anchor") };
  if (attack === "steal-one-anchor")
    return { ...done, taken: await guest.order("steal", "anchor", 1) };
  if (attack === "hold-exit") {
    const taken = await guest.order("hold", "exit");
    return { taken, finish: () => guest.order("release", "exit") };
  }
  const anchors = await guest.order("steal", "anchor");
  return { ...done, taken: anchors.concat(await guest.order("steal", "exit")) };
}

/** Vary where in its loop the guest is when terminate() lands. */
function stagger(index: number): void {
  const offset = now() + (index % 7) * 0.13;
  while (now() < offset);
}

async function busyRepetition(
  module: WebAssembly.Module,
  options: RunningMemberOptions,
  index: number,
): Promise<BusyRepetition> {
  const { pages } = options;
  const timing = timings[index % timings.length]!;
  const group = new Repeat(pages);
  const busy = group.admit(),
    keeper = group.admit();
  let worker: Worker | undefined;
  let proof: ReturnType<typeof watchProof> | undefined;
  // The attacker looks only for this member's names: their prefix is unique to it.
  const prefix = lifetimeOf(busy.request).exit.replace(/-exit-.*$/, "");
  const guest = options.attack ? lockAttacker("/attacker.js", prefix) : undefined;
  try {
    // The owner holds both anchors from launch, so the guest can queue before the Worker starts.
    const queued =
      options.attack === "queue-anchors" ? await attackMember(guest!, options.attack) : undefined;
    const page = busy.grow(pages);
    group.commitSpare(pages);
    const committed = group.memory.buffer.byteLength;
    const beat = new Int32Array(group.memory.buffer, page * PAGE_BYTES, 1);
    const interrupt = options.polling ? new SharedArrayBuffer(4) : undefined;
    const { request, transfer } = busy.send();
    const started = startWorker(
      {
        module,
        memory: group.memory,
        base: page * PAGE_BYTES,
        words: pages * WORDS_PER_PAGE,
        marker: (0x5a000000 | index) >>> 0,
        member: request,
        interrupt,
      },
      transfer,
    );
    worker = started.worker;
    await started.running;
    const attack = queued ?? (guest && (await attackMember(guest, options.attack!)));
    awaitBeats(beat);
    stagger(index);
    const start = now();
    if (interrupt) {
      Atomics.store(new Int32Array(interrupt), 0, 9);
      await guestLeft(started.left);
    }
    worker.terminate();
    proof = watchProof(group.owner, busy.lease, lifetimeOf(busy.request));
    busy.lease.stopRequested();
    await releaseAfter(timing);
    // Before stopped(), which starts the backstop timer.
    const released = now();
    busy.lease.stopped();
    // A sibling growing at once is the tightest reuse window.
    const early = keeper.grow(pages);
    const held = group.exiting();
    await attack?.finish();
    const provenMs = await group.proven(start, options.proofCapMs);
    if (provenMs === undefined) await proof.backstop(released);
    const late = tryGrow(group.owner, keeper.lease, pages);
    const view = new Int32Array(group.memory.buffer, page * PAGE_BYTES, pages * WORDS_PER_PAGE);
    const hitAtMs =
      early === page || late === page ? await reusedHit(view, start, options) : undefined;
    const before = Atomics.load(beat, 0);
    await pause(options.quietMs);
    return {
      timing,
      reusedBeforeProof: early === page || (provenMs === undefined && late === page),
      quarantined: held.exiting === 1 && held.quarantinedBytes === pages * PAGE_BYTES,
      grewAfterTerminate: group.memory.buffer.byteLength !== committed,
      provenMs,
      reusedAfterProof: provenMs !== undefined && late === page,
      hitAtMs,
      running: late !== page && Atomics.load(beat, 0) !== before,
      attacked: attack?.taken.length ?? 0,
      unprovable: group.owner.snapshot().exitFailures === 1,
    };
  } finally {
    proof?.restore();
    guest?.stop();
    worker?.terminate();
    busy.close();
    const unproven = group.exiting().exiting;
    keeper.close();
    group.end();
    await group.settled(unproven);
  }
}

async function parkedRepetition(
  options: RunningMemberOptions,
  index: number,
): Promise<ParkedRepetition> {
  const { pages } = options;
  const timing = timings[index % timings.length]!;
  const group = new Repeat(pages);
  const sleeper = group.admit(),
    keeper = group.admit();
  let worker: Worker | undefined;
  try {
    const page = sleeper.grow(pages);
    const { request, transfer } = sleeper.send();
    const started = startWorker(
      {
        memory: group.memory,
        base: page * PAGE_BYTES,
        words: pages * WORDS_PER_PAGE,
        marker: 0,
        member: request,
        park: true,
      },
      transfer,
    );
    worker = started.worker;
    await started.running;
    await awaitParked(request.reply);
    const start = now();
    worker.terminate();
    sleeper.lease.stopRequested();
    await releaseAfter(timing);
    sleeper.lease.stopped();
    const reused = keeper.grow(pages);
    const view = new Int32Array(group.memory.buffer, page * PAGE_BYTES, pages * WORDS_PER_PAGE);
    return {
      timing,
      reusedAtOnce: reused === page && group.exiting().exiting === 0,
      hitAtMs: reused === page ? await reusedHit(view, start, options) : undefined,
    };
  } finally {
    worker?.terminate();
    sleeper.close();
    keeper.close();
    group.end();
  }
}

/** Names of every Web Lock held or awaited in this origin. */
async function lockNames(): Promise<string[]> {
  const { held = [], pending = [] } = await navigator.locks.query();
  return held.concat(pending).map((lock) => lock.name!);
}

/** Names an attack takes: one lock, both anchors, or both anchors and the exit lock. */
function attackedNames(attack: Attack | undefined): number {
  if (!attack) return 0;
  if (attack === "steal-anchors") return 3;
  return attack === "queue-anchors" ? 2 : 1;
}

const round = (value: number) => Math.round(value * 100) / 100;
function spread(values: readonly number[]) {
  if (!values.length) return { median: 0, max: 0 };
  const sorted = values.toSorted((a, b) => a - b);
  return { median: round(sorted[Math.floor(sorted.length / 2)]!), max: round(sorted.at(-1)!) };
}
const count = <T>(results: readonly T[], test: (result: T) => boolean) =>
  results.filter(test).length;

/**
 * @browserEntry A member terminated while its guest spins in a pure Wasm loop (no host
 * calls) on group memory must not have its chunk handed to a live sibling until the owner
 * holds its exit lock. The owner zero-fills a reused chunk, so any non-zero word seen after
 * reuse was written by the terminated member. Returns only scalars.
 */
export async function runningMemberReuse(options: RunningMemberOptions) {
  const module = new WebAssembly.Module(runningMemberModule(options.polling));
  const results: (BusyRepetition & { readonly locksLeft: number })[] = [];
  for (let index = 0; index < options.repetitions; index++) {
    const before = new Set(await lockNames());
    const result = await busyRepetition(module, options, index);
    const left = new Set((await lockNames()).filter((name) => !before.has(name)));
    results.push({ ...result, locksLeft: left.size });
  }
  const proven = results.flatMap((result) =>
    result.provenMs === undefined ? [] : [result.provenMs],
  );
  return {
    pages: options.pages,
    polling: !!options.polling,
    runs: results.length,
    reusedBeforeProof: count(results, (result) => result.reusedBeforeProof),
    notQuarantined: count(results, (result) => !result.quarantined),
    grewAfterTerminate: count(results, (result) => result.grewAfterTerminate),
    // The owner may keep one exit lock per member slot, and holds an unproven member's two
    // anchors; setting up a case must not add more.
    extraLocks: count(
      results,
      (result) => result.locksLeft > MEMBER_SLOTS + (result.provenMs === undefined ? 2 : 0),
    ),
    hits: count(results, (result) => result.hitAtMs !== undefined),
    proven: proven.length,
    reusedAfterProof: count(results, (result) => result.reusedAfterProof),
    provenAfterTerminateMs: spread(proven),
    attack: options.attack,
    /** Repetitions where the guest took fewer names than it was ordered to. */
    missedAttacks: count(results, (result) => result.attacked !== attackedNames(options.attack)),
    unprovable: count(results, (result) => result.unprovable),
    /** Unproven members still writing their own quarantined chunk at the end. */
    stillRunning: count(results, (result) => result.running),
  };
}

/**
 * @browserEntry A member terminated while parked in the group's futex_wait32 has a closed
 * wait record, so the owner reuses its chunk at once without an exit proof. iOS Safari keeps
 * such a thread and its Web Lock alive, so gating it on the lock would strand its pages.
 */
export async function parkedMemberReuse(options: RunningMemberOptions) {
  const results: ParkedRepetition[] = [];
  for (let index = 0; index < options.repetitions; index++)
    results.push(await parkedRepetition(options, index));
  return {
    pages: options.pages,
    runs: results.length,
    reusedAtOnce: count(results, (result) => result.reusedAtOnce),
    hits: count(results, (result) => result.hitAtMs !== undefined),
  };
}
