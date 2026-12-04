import { SharedFilesystem } from "../browser/shared-fs.js";
import { VfsWorkerHostClient } from "../vfs/worker/host-client.js";

/** Generous hang cap: the page learns of the Worker's exit within milliseconds. */
const HANG_CAP_MS = 15_000;
const LOCK_PREFIX = "waffle-vfs-kernel-exit-";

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
  | "exitAfterManyOperations"
  | "exitDuringDispose"
  | "exitAtStartup"
  | "exitDuringInit"
  | "guestStealsExitLock"
  | "disposeReleasesLocks"
  | "callerOwnedDisposeReleasesLocks"
  | "callerOwnedRetryStaysHealthy"
  | "retryIgnoresEarlierOwnerLost"
  | "retryIgnoresEarlierAcknowledgement";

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

/** Rejects with the filesystem's error once it fails; nothing else waits on a stolen lock. */
async function failure(fs: SharedFilesystem): Promise<never> {
  const deadline = performance.now() + HANG_CAP_MS;
  while (fs.state.status !== "failed" && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw fs.state.status === "failed" ? fs.state.error : new Error(`still ${fs.state.status}`);
}

/** The exit locks still held or queued, once they have had time to go. */
async function lockCount(): Promise<string> {
  const deadline = performance.now() + HANG_CAP_MS;
  let counts = "";
  while (performance.now() < deadline) {
    const { held = [], pending = [] } = await navigator.locks.query();
    const ours = (lock: LockInfo) => (lock.name ?? "").startsWith(LOCK_PREFIX);
    const heldCount = held.filter(ours).length;
    const pendingCount = pending.filter(ours).length;
    counts = `held ${heldCount}, pending ${pendingCount}`;
    if (heldCount + pendingCount === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return `exit locks: ${counts}`;
}

/** Exit after real work, while requests wait: both reject with the exit. */
async function exitAfterManyOperations(): Promise<SilentExitReport> {
  const fs = openFilesystem();
  await fs.ready();
  for (let index = 0; index < 50; index++) {
    await fs.writeFile(`/file-${index}`, `body ${index}`);
    await fs.readText(`/file-${index}`);
  }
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

/** Exit once the exit lock is held, before `init` is admitted, or while serving `init`. */
async function exitDuringStartup(hash: string): Promise<SilentExitReport> {
  const fs = openFilesystem(hash);
  return report(fs, [await outcome(fs.ready())]);
}

/**
 * Same-origin code steals the exit lock from a live kernel and keeps it, so the page's waiter is
 * never granted. Accepted: the filesystem fails, as it would on any other stolen lock of the
 * origin; it never hangs or stays `ready`.
 */
async function guestStealsExitLock(): Promise<SilentExitReport> {
  const fs = openFilesystem();
  await fs.ready();
  const { held = [] } = await navigator.locks.query();
  const name = held.find((lock) => (lock.name ?? "").startsWith(LOCK_PREFIX))?.name ?? "";
  const stolen = Promise.withResolvers<void>();
  const giveBack = Promise.withResolvers<void>();
  void navigator.locks.request(name, { steal: true }, () => {
    stolen.resolve();
    return giveBack.promise;
  });
  await stolen.promise;
  try {
    return await report(fs, [await outcome(failure(fs)), await outcome(fs.stat("/"))]);
  } finally {
    giveBack.resolve();
  }
}

async function disposeReleasesLocks(): Promise<SilentExitReport> {
  const fs = openFilesystem();
  await fs.ready();
  const calls = [await outcome(fs.writeFile("/note", "kept"))];
  const dispose = await outcome(fs.dispose());
  calls.push(await lockCount());
  return { calls, status: "", error: "", dispose, final: fs.state.status };
}

/** A Worker the page keeps alive lets its exit lock go on disposal. */
async function callerOwnedDisposeReleasesLocks(): Promise<SilentExitReport> {
  const worker = new Worker("/silent-exit-fs-worker.js", { type: "module" });
  try {
    const client = await VfsWorkerHostClient.open(
      { mounts: [{ at: "/", type: "tmpfs" }] },
      { worker },
    );
    const calls = [await outcome(client.writeFile("/note", new Uint8Array([1])))];
    const dispose = await outcome(client.dispose());
    calls.push(await lockCount());
    return { calls, status: "", error: "", dispose, final: "" };
  } finally {
    worker.terminate();
  }
}

/** Exit locks held and queued once the page's waiter is queued behind the Worker's hold. */
async function watching(): Promise<string> {
  const deadline = performance.now() + HANG_CAP_MS;
  let counts = "";
  while (performance.now() < deadline) {
    const { held = [], pending = [] } = await navigator.locks.query();
    const ours = (lock: LockInfo) => (lock.name ?? "").startsWith(LOCK_PREFIX);
    counts = `held ${held.filter(ours).length}, pending ${pending.filter(ours).length}`;
    if (counts === "held 1, pending 1") break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return `exit locks: ${counts}`;
}

/**
 * A refused startup on a Worker the page keeps, then a good one on the same Worker: the second
 * exit lock must not inherit the first one's release.
 */
async function callerOwnedRetryStaysHealthy(): Promise<SilentExitReport> {
  const worker = new Worker("/silent-exit-fs-worker.js", { type: "module" });
  try {
    const workspace = "w".repeat(2048);
    const refused = VfsWorkerHostClient.open(
      { mounts: [{ at: "/", type: "diskfs", backend: "indexeddb", workspace }] },
      { worker },
    );
    const calls = [(await outcome(refused)).startsWith("rejected") ? "refused" : "admitted"];
    const client = await VfsWorkerHostClient.open(
      { mounts: [{ at: "/", type: "tmpfs" }] },
      { worker },
    );
    calls.push(await outcome(client.stat("/")));
    calls.push(await watching());
    calls.push(client.failure?.message ?? "healthy");
    const dispose = await outcome(client.dispose());
    return { calls, status: "", error: "", dispose, final: "" };
  } finally {
    worker.terminate();
  }
}

/** The retry's outcome on a shared Worker: it serves, keeps its lock watched, and stays healthy. */
async function retryHealth(
  retry: ReturnType<typeof VfsWorkerHostClient.create>,
  calls: string[],
): Promise<SilentExitReport> {
  calls.push(await outcome(retry.ready));
  calls.push(await outcome(retry.client.stat("/")));
  calls.push(await watching());
  calls.push(retry.client.failure?.message ?? "healthy");
  const dispose = await outcome(retry.client.dispose());
  return { calls, status: "", error: "", dispose, final: "" };
}

/**
 * Resolves once the Worker's `owner-lost` for exit lock `name` has reached the page. The page's
 * `onmessage` was registered first, so the client owning the port has already handled it.
 */
function ownerLostReported(worker: Worker, name: string): Promise<void> {
  const reported = Promise.withResolvers<void>();
  const seen = (event: MessageEvent) => {
    const data = event.data as { readonly type?: string; readonly exitLock?: string } | null;
    if (data?.type !== "owner-lost" || data.exitLock !== name) return;
    worker.removeEventListener("message", seen);
    reported.resolve();
  };
  worker.addEventListener("message", seen);
  return reported.promise;
}

/**
 * A retry takes over the shared Worker's port, then the earlier client's exit lock is taken. The
 * Worker's `owner-lost` names the earlier lock, so the retry ignores it. The kernel is already
 * initialized, so the retry's `init` is refused, but it still serves.
 *
 * The retry takes the port before the steal. Web Locks do not order the Worker's loss of a stolen
 * lock against the thief's grant, so a retry made in the grant callback can find that the earlier
 * client already received the `owner-lost` and failed.
 */
async function retryIgnoresEarlierOwnerLost(): Promise<SilentExitReport> {
  const worker = new Worker("/silent-exit-fs-worker.js", { type: "module" });
  const giveBack = Promise.withResolvers<void>();
  try {
    const config = { mounts: [{ at: "/", type: "tmpfs" as const }] };
    await VfsWorkerHostClient.open(config, { worker });
    const { held = [] } = await navigator.locks.query();
    const name = held.find((lock) => (lock.name ?? "").startsWith(LOCK_PREFIX))?.name;
    const retry = VfsWorkerHostClient.create(config, { worker });
    if (name === undefined) return await retryHealth(retry, ["not held"]);
    const lost = ownerLostReported(worker, name);
    void navigator.locks.request(name, { steal: true }, () => giveBack.promise);
    const taken = (await outcome(lost)) === "resolved" ? "taken" : "loss not reported";
    return await retryHealth(retry, [taken]);
  } finally {
    giveBack.resolve();
    worker.terminate();
  }
}

/**
 * The first startup's `init` cannot be posted, and the retry takes over the shared Worker at once,
 * before the first exit lock is answered. That answer names the earlier lock, so the retry waits
 * for its own.
 */
async function retryIgnoresEarlierAcknowledgement(): Promise<SilentExitReport> {
  const worker = new Worker("/silent-exit-fs-worker.js", { type: "module" });
  try {
    const uncloneable = { mounts: [{ at: "/", type: "tmpfs" }], unsent: () => {} };
    const first = VfsWorkerHostClient.create(uncloneable as never, { worker });
    const retry = VfsWorkerHostClient.create({ mounts: [{ at: "/", type: "tmpfs" }] }, { worker });
    const firstOutcome = await outcome(first.ready);
    const calls = [firstOutcome.startsWith("rejected") ? "unsent" : firstOutcome];
    return await retryHealth(retry, calls);
  } finally {
    worker.terminate();
  }
}

const cases: Record<SilentExitCase, () => Promise<SilentExitReport>> = {
  exitAfterManyOperations,
  exitDuringDispose,
  exitAtStartup: () => exitDuringStartup("#startup"),
  exitDuringInit: () => exitDuringStartup("#init"),
  guestStealsExitLock,
  disposeReleasesLocks,
  callerOwnedDisposeReleasesLocks,
  callerOwnedRetryStaysHealthy,
  retryIgnoresEarlierOwnerLost,
  retryIgnoresEarlierAcknowledgement,
};

/** @browserEntry Run one silent-exit case against the real kernel Worker. */
export function silentExitCase(name: SilentExitCase): Promise<SilentExitReport> {
  return cases[name]();
}
