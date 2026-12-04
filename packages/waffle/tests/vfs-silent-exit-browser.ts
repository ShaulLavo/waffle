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
  | "guestStealsBoth";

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
  order(action: "steal" | "hold" | "release", kind: "exit" | "anchor"): Promise<string[]>;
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
    order: (action, kind) =>
      new Promise((resolve) => {
        const id = nextId++;
        replies.set(id, resolve);
        worker.postMessage({ id, prefix: LOCK_PREFIX, action, kind });
      }),
    stop: () => worker.terminate(),
  };
}

/** Wait until the kernel holds a `kind` lock the guest did not touch: the page re-armed. */
async function rearmed(kind: "exit" | "anchor", touched: readonly string[]): Promise<boolean> {
  const deadline = performance.now() + HANG_CAP_MS;
  while (performance.now() < deadline) {
    const { held = [] } = await navigator.locks.query();
    const fresh = held.some((lock) => {
      const name = lock.name ?? "";
      return name.startsWith(LOCK_PREFIX) && name.includes(`-${kind}-`) && !touched.includes(name);
    });
    if (fresh) return true;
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
  kind: "exit" | "anchor",
): Promise<SilentExitReport> {
  const fs = openFilesystem();
  await fs.ready();
  const guest = attacker();
  try {
    const calls: string[] = [];
    const touched = await attack(guest, fs, calls);
    calls.push(touched.length > 0 ? "touched" : "touched nothing");
    calls.push((await rearmed(kind, touched)) ? "rearmed" : "not rearmed");
    calls.push(await outcome(fs.stat("/")));
    calls.push(fs.state.status);
    calls.push(await outcome(fs.stat("/exit-silently")));
    return await report(fs, calls);
  } finally {
    guest.stop();
  }
}

const cases: Record<SilentExitCase, () => Promise<SilentExitReport>> = {
  exitWhileRequestsPend,
  exitDuringDispose,
  exitDuringStartup,
  guestStealsExitLock: () => guestAttack((guest) => guest.order("steal", "exit"), "exit"),
  // Held, the stolen lock keeps the page waiting; released, the page re-checks and re-arms.
  guestHoldsExitLock: () =>
    guestAttack(async (guest, fs, calls) => {
      const touched = await guest.order("hold", "exit");
      calls.push(await outcome(fs.stat("/")));
      calls.push(fs.state.status);
      await guest.order("release", "exit");
      return touched;
    }, "exit"),
  guestStealsAnchor: () => guestAttack((guest) => guest.order("steal", "anchor"), "anchor"),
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
    }, "exit"),
};

/** @browserEntry Run one silent-exit case against the real kernel Worker. */
export function silentExitCase(name: SilentExitCase): Promise<SilentExitReport> {
  return cases[name]();
}
