import { wakeDirectory } from "../../proc/directory.ts";
import { writeRecord } from "../owner-record.ts";
import { OWNER_PROGRESS, type OwnerWatchMessage } from "../owner-watch.ts";

/**
 * The owner harness watchdog, on a thread of its own. A blocking spawn parks the test thread in
 * an untimed `atomicsWait` until the owner answers on the lane; if the owner never does, the
 * test file hangs until the CI job's timeout and nobody learns why. Past the hang cap this
 * thread records how far the owner got, sets the harness fault cell and wakes the directory, so
 * the waiting spawn fails with EIO and the harness reports the record. It never shortens a
 * spawn that is making progress: only a lane state that stays the same for the whole cap counts.
 */
declare const self: Worker;

const PHASES = ["none", "PENDING", "CLAIMED", "DONE", "CANCELLED"];
const DONE = 3;
const CANCELLED = 4;
const POLL_MS = 1000;
const PROBE_MS = 5000;

interface Watch {
  readonly deadline: number;
  readonly fault: SharedArrayBuffer;
  readonly progress: Int32Array;
  readonly record: SharedArrayBuffer;
  readonly probe: MessagePort;
  readonly lanes: Lane[];
  firing: boolean;
}

interface Lane {
  readonly state: BigInt64Array;
  readonly directory: SharedArrayBuffer;
  readonly label: string;
  seen: bigint;
  since: number;
  /** The watchdog already acknowledged this lane's answered request. */
  spared: boolean;
}

const watches = new Map<number, Watch>();
let timer: ReturnType<typeof setInterval> | undefined;

self.onmessage = (event: MessageEvent) => {
  const message = event.data as OwnerWatchMessage;
  if (message.type === "watch") {
    watches.set(message.id, {
      deadline: message.deadline,
      fault: message.fault,
      progress: new Int32Array(message.progress),
      record: message.record,
      probe: message.probe,
      lanes: [],
      firing: false,
    });
    timer ??= setInterval(scan, POLL_MS);
    return;
  }
  if (message.type === "lane") {
    const watch = watches.get(message.id);
    if (!watch) return;
    watch.lanes.push({
      state: new BigInt64Array(message.lane, 0, 1),
      directory: message.directory,
      label: message.label,
      seen: 0n,
      since: performance.now(),
      spared: false,
    });
    // A lane registered after the verdict missed its wake: its guest may already be parked.
    if (Atomics.load(new Int32Array(watch.fault), 0)) wakeDirectory(message.directory);
    return;
  }
  watches.get(message.id)?.probe.close();
  watches.delete(message.id);
  if (watches.size) return;
  clearInterval(timer);
  timer = undefined;
};

function scan(): void {
  const now = performance.now();
  for (const watch of watches.values()) {
    if (watch.firing) continue;
    const stuck = watch.lanes.find((lane) => stalled(watch, lane, now));
    if (stuck) void fire(watch, stuck, now);
  }
}

/**
 * A lane whose request stayed PENDING or CLAIMED, unchanged, for the whole cap. A request that
 * sat answered (DONE) for the cap is acknowledged once as spared; an idle lane never is.
 */
function stalled(watch: Watch, lane: Lane, now: number): boolean {
  const state = Atomics.load(lane.state, 0);
  if (state !== lane.seen) {
    lane.seen = state;
    lane.since = now;
    lane.spared = false;
    return false;
  }
  if (now - lane.since < watch.deadline) return false;
  const phase = Number(state & 0xffn);
  if (phase === 1 || phase === 2) return true;
  if (phase === DONE && !lane.spared) spare(watch, lane, state);
  return false;
}

/** Acknowledge that the request in lane word `word` was answered: publish its id. */
function spare(watch: Watch, lane: Lane, word: bigint): void {
  lane.spared = true;
  Atomics.store(watch.progress, OWNER_PROGRESS.SPARED, Number(word >> 8n));
}

async function fire(watch: Watch, lane: Lane, now: number): Promise<void> {
  watch.firing = true;
  const answered = await probeOwner(watch);
  const seen = lane.seen;
  // The verdict and the owner's completion exclude each other on the lane word: cancelling the
  // exact request fails once the owner finished it, and the owner completes only its claim.
  const cancelled = (seen & ~0xffn) | BigInt(CANCELLED);
  const found = Atomics.compareExchange(lane.state, 0, seen, cancelled);
  if (found !== seen) {
    watch.firing = false;
    // Acknowledge only the owner's answer to this request, never a cancellation or a new one.
    const answered = (seen & ~0xffn) | BigInt(DONE);
    if (found === answered) spare(watch, lane, found);
    return;
  }
  const progress = watch.progress;
  const record = [
    `owner watchdog: ${lane.label} request ${seen >> 8n} stayed ${PHASES[Number(seen & 0xffn)]}`,
    `for ${Math.round((now - lane.since) / 1000)} s.`,
    `Owner images registered: ${Atomics.load(progress, OWNER_PROGRESS.IMAGES)};`,
    `spawn requests delivered to its image ports: ${Atomics.load(progress, OWNER_PROGRESS.DELIVERED)};`,
    `uncaught owner errors: ${Atomics.load(progress, OWNER_PROGRESS.ERRORS)};`,
    `owner thread answered a probe within ${PROBE_MS / 1000} s: ${answered ? "yes" : "no"}.`,
  ].join(" ");
  writeRecord(watch.record, record);
  // The fault is the whole owner's: every guest of this harness, in any directory, sees it.
  Atomics.store(new Int32Array(watch.fault), 0, 1);
  for (const each of new Set(watch.lanes.map((watched) => watched.directory))) wakeDirectory(each);
}

/** Whether the owner's event loop still runs: it answers on its own probe port. */
function probeOwner(watch: Watch): Promise<boolean> {
  const before = Atomics.load(watch.progress, OWNER_PROGRESS.PROBES);
  const answered = Promise.withResolvers<boolean>();
  const timeout = setTimeout(() => answered.resolve(false), PROBE_MS);
  watch.probe.onmessage = () => {
    clearTimeout(timeout);
    answered.resolve(Atomics.load(watch.progress, OWNER_PROGRESS.PROBES) > before);
  };
  watch.probe.postMessage("probe");
  return answered.promise;
}
