import { SharedFilesystem } from "../browser/shared-fs.js";

/** Generous hang cap: a fenced client settles within milliseconds of the Worker's exit. */
const HANG_CAP_MS = 15_000;
const LOCK_PREFIX = "waffle-vfs-kernel-";

export interface SilentExitReport {
  /** Each awaited call's outcome, in order: `resolved`, `rejected: <message>` or `hung`. */
  readonly calls: readonly string[];
  /** The filesystem status, and its error, once the exit was reported. */
  readonly status: string;
  readonly error: string;
  readonly dispose: string;
  readonly final: string;
}

export type SilentExitCase =
  | "exitWhileRequestsPend"
  | "exitDuringDispose"
  | "exitDuringStartup"
  | "guestStealsExitLock"
  | "guestHoldsExitLock"
  | "guestStealsAnchor"
  | "guestStealsBoth"
  | "exitDuringExitLockRearm"
  | "exitDuringAnchorRearm"
  | "exitWhileGuestQueues"
  | "exitWhileGuestKeepsExitLock"
  | "boundedAfterSteals";

function outcome(promise: Promise<unknown>): Promise<string> {
  const settled = promise.then(
    () => "resolved",
    (error: unknown) => `rejected: ${error instanceof Error ? error.message : String(error)}`,
  );
  const hung = new Promise<string>((resolve) => setTimeout(() => resolve("hung"), HANG_CAP_MS));
  return Promise.race([settled, hung]);
}

function openFilesystem(hash = ""): SharedFilesystem {
  return new SharedFilesystem({
    storage: "memory",
    worker: () => new Worker(`/silent-exit-fs-worker.js${hash}`, { type: "module" }),
  });
}

async function report(fs: SharedFilesystem, calls: readonly string[]): Promise<SilentExitReport> {
  const state = fs.state;
  const error = state.status === "failed" ? (state.error?.message ?? "") : "";
  const dispose = await outcome(fs.dispose());
  return { calls, status: state.status, error, dispose, final: fs.state.status };
}

/** Exit while requests wait: both reject with the exit, and the filesystem leaves `ready`. */
async function exitWhileRequestsPend(): Promise<SilentExitReport> {
  const fs = openFilesystem();
  await fs.ready();
  const calls = await Promise.all([
    outcome(fs.stat("/exit-silently")),
    outcome(fs.readFile("/never-answered")),
  ]);
  return report(fs, calls);
}

/** Exit instead of answering the disposal. */
async function exitDuringDispose(): Promise<SilentExitReport> {
  const fs = openFilesystem("#dispose");
  await fs.ready();
  const dispose = await outcome(fs.dispose());
  return { calls: [], status: "", error: "", dispose, final: fs.state.status };
}

/** Exit during startup, before `ready()` resolves. */
async function exitDuringStartup(): Promise<SilentExitReport> {
  const fs = openFilesystem("#init");
  return report(fs, [await outcome(fs.ready())]);
}

interface Guest {
  order(
    action: "steal" | "hold" | "queue" | "release",
    kind: "exit" | "anchor",
    limit?: number,
  ): Promise<string[]>;
  stop(): void;
}

function attacker(): Guest {
  const worker = new Worker("/lock-attacker-worker.js", { type: "module" });
  const replies = new Map<number, (names: string[]) => void>();
  let nextId = 0;
  worker.onmessage = (event: MessageEvent<{ id: number; names: string[] }>) => {
    replies.get(event.data.id)?.(event.data.names);
    replies.delete(event.data.id);
  };
  return {
    order: (action, kind, limit) =>
      new Promise((resolve) => {
        const id = nextId++;
        replies.set(id, resolve);
        worker.postMessage({ id, prefix: LOCK_PREFIX, action, kind, limit });
      }),
    stop: () => worker.terminate(),
  };
}

/**
 * Wait until the page re-armed: the kernel holds an exit lock the guest did not touch, and the page
 * holds two anchors with a request queued on each. Later answers then follow the arm's receipt.
 */
async function rearmed(touched: readonly string[]): Promise<boolean> {
  const deadline = performance.now() + HANG_CAP_MS;
  const ours = (kind: string) => (lock: LockInfo) => {
    const name = lock.name ?? "";
    return name.startsWith(LOCK_PREFIX) && name.includes(`-${kind}-`) && !touched.includes(name);
  };
  while (performance.now() < deadline) {
    const { held = [], pending = [] } = await navigator.locks.query();
    const anchors = held.filter(ours("anchor"));
    const queued = anchors.every((anchor) => pending.some((lock) => lock.name === anchor.name));
    if (held.some(ours("exit")) && anchors.length === 2 && queued) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

/**
 * A guest forges exit signals; the kernel stays up and re-arms. Calls: the attack touched a lock,
 * the page re-armed, a request after the attack, then the real silent exit.
 */
async function guestAttack(
  attack: (guest: Guest, fs: SharedFilesystem, calls: string[]) => Promise<string[]>,
): Promise<SilentExitReport> {
  const fs = openFilesystem();
  await fs.ready();
  const guest = attacker();
  try {
    const calls: string[] = [];
    const touched = await attack(guest, fs, calls);
    calls.push(touched.length > 0 ? "touched" : "touched nothing");
    calls.push((await rearmed(touched)) ? "rearmed" : "not rearmed");
    calls.push(await outcome(fs.stat("/")));
    calls.push(fs.state.status);
    calls.push(await outcome(fs.stat("/exit-silently")));
    return await report(fs, calls);
  } finally {
    guest.stop();
  }
}

/**
 * Rejects with the filesystem's error once it fails. `#rearm` kernels exit on the page's own
 * re-arm, which no request can wait on.
 */
async function failure(fs: SharedFilesystem): Promise<never> {
  while (fs.state.status !== "failed") await new Promise((resolve) => setTimeout(resolve, 20));
  throw fs.state.error ?? new Error("failed without an error");
}

/**
 * A guest acts on the kernel's locks, then the kernel exits on its own. Calls: the attack touched
 * a lock, then the exit's outcome.
 */
async function exitAfterAttack(
  hash: string,
  attack: (guest: Guest) => Promise<string[]>,
  exit: (fs: SharedFilesystem) => Promise<unknown> = failure,
): Promise<SilentExitReport> {
  const fs = openFilesystem(hash);
  await fs.ready();
  const guest = attacker();
  try {
    const touched = await attack(guest);
    const calls = [touched.length > 0 ? "touched" : "touched nothing"];
    calls.push(await outcome(exit(fs)));
    await guest.order("release", "exit");
    return await report(fs, calls);
  } finally {
    guest.stop();
  }
}

/** Held and queued kernel locks, by kind, once the page has settled after an attack. */
async function settledLocks(bound: number): Promise<string> {
  const deadline = performance.now() + HANG_CAP_MS;
  let counts = "";
  while (performance.now() < deadline) {
    const { held = [], pending = [] } = await navigator.locks.query();
    const ours = (lock: LockInfo) => (lock.name ?? "").startsWith(LOCK_PREFIX);
    const heldCount = held.filter(ours).length;
    const pendingCount = pending.filter(ours).length;
    counts = `held ${heldCount}, pending ${pendingCount}`;
    if (heldCount <= bound && pendingCount <= bound) return `bounded (${counts})`;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return `unbounded (${counts})`;
}

const cases: Record<SilentExitCase, () => Promise<SilentExitReport>> = {
  exitWhileRequestsPend,
  exitDuringDispose,
  exitDuringStartup,
  guestStealsExitLock: () => guestAttack((guest) => guest.order("steal", "exit")),
  // Held, the stolen lock keeps the page waiting; released, the page re-checks and re-arms.
  guestHoldsExitLock: () =>
    guestAttack(async (guest, fs, calls) => {
      const touched = await guest.order("hold", "exit");
      calls.push(await outcome(fs.stat("/")));
      calls.push(fs.state.status);
      await guest.order("release", "exit");
      return touched;
    }),
  guestStealsAnchor: () => guestAttack((guest) => guest.order("steal", "anchor")),
  // Both stolen back to back, repeatedly, to race the page's re-check against its anchor loss.
  guestStealsBoth: () =>
    guestAttack(async (guest) => {
      let touched: string[] = [];
      for (let round = 0; round < 10; round++) {
        const [anchors, exits] = await Promise.all([
          guest.order("steal", "anchor"),
          guest.order("steal", "exit"),
        ]);
        touched = touched.concat(anchors, exits);
      }
      return touched;
    }),
  // The exit lock is stolen and released, so the page re-arms; the kernel exits instead of
  // answering. The old waiter is spent, so the backstop proves the exit.
  exitDuringExitLockRearm: () => exitAfterAttack("#rearm", (guest) => guest.order("steal", "exit")),
  // One anchor is stolen, so the page re-arms; the kernel exits instead of answering. The old
  // exit waiter still watches and the other anchor still proves it.
  exitDuringAnchorRearm: () =>
    exitAfterAttack("#rearm", (guest) => guest.order("steal", "anchor", 1)),
  // A guest queues its own requests on the anchors; the kernel's absence is still the proof.
  exitWhileGuestQueues: () =>
    exitAfterAttack(
      "",
      (guest) => guest.order("queue", "anchor"),
      (fs) => fs.stat("/exit-silently"),
    ),
  // A guest keeps the stolen exit lock, so no hint can come; the backstop still proves the exit.
  exitWhileGuestKeepsExitLock: () =>
    exitAfterAttack(
      "",
      (guest) => guest.order("hold", "exit"),
      (fs) => fs.stat("/exit-silently"),
    ),
  // Many steals leave at most the steady pair: two anchors and one exit lock held, the kernel's
  // two anchor requests and the page's exit waiter queued.
  boundedAfterSteals: () =>
    guestAttack(async (guest, _fs, calls) => {
      let touched: string[] = [];
      for (let round = 0; round < 25; round++) {
        const [anchors, exits] = await Promise.all([
          guest.order("steal", "anchor", 1),
          guest.order("steal", "exit"),
        ]);
        touched = touched.concat(anchors, exits);
      }
      await rearmed(touched);
      calls.push(await settledLocks(3));
      return touched;
    }),
};

/** @browserEntry Run one silent-exit case against the real kernel Worker. */
export function silentExitCase(name: SilentExitCase): Promise<SilentExitReport> {
  return cases[name]();
}
