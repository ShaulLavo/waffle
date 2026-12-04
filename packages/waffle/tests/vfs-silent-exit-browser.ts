import { SharedFilesystem } from "../browser/shared-fs.js";

/** Generous hang cap: a fenced client settles within milliseconds of the Worker's exit. */
const HANG_CAP_MS = 15_000;

export interface SilentExitReport {
  /** Each pending request's outcome: `rejected: <message>`, `resolved` or `hung`. */
  readonly pending: readonly string[];
  /** The filesystem status right after the requests settled. */
  readonly statusAfterExit: string;
  readonly dispose: string;
  readonly statusAfterDispose: string;
}

function outcome(promise: Promise<unknown>): Promise<string> {
  const settled = promise.then(
    () => "resolved",
    (error: unknown) => `rejected: ${error instanceof Error ? error.message : String(error)}`,
  );
  const hung = new Promise<string>((resolve) => setTimeout(() => resolve("hung"), HANG_CAP_MS));
  return Promise.race([settled, hung]);
}

async function openFilesystem(hash: string): Promise<SharedFilesystem> {
  const fs = new SharedFilesystem({
    storage: "memory",
    worker: () => new Worker(`/silent-exit-fs-worker.js${hash}`, { type: "module" }),
  });
  await fs.ready();
  return fs;
}

/**
 * @browserEntry The kernel Worker calls `self.close()` while page requests wait on it: they
 * reject, the filesystem leaves `ready`, and `dispose()` resolves.
 */
export async function exitWhileRequestsPend(): Promise<SilentExitReport> {
  const fs = await openFilesystem("");
  const pending = await Promise.all([
    outcome(fs.stat("/exit-silently")),
    outcome(fs.readFile("/never-answered")),
  ]);
  const statusAfterExit = fs.state.status;
  const dispose = await outcome(fs.dispose());
  return { pending, statusAfterExit, dispose, statusAfterDispose: fs.state.status };
}

/** @browserEntry The kernel Worker calls `self.close()` instead of answering its disposal. */
export async function exitDuringDispose(): Promise<SilentExitReport> {
  const fs = await openFilesystem("#dispose");
  const dispose = await outcome(fs.dispose());
  return { pending: [], statusAfterExit: "", dispose, statusAfterDispose: fs.state.status };
}
