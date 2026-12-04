import { unlinkSync } from "node:fs";
import { heldFiles } from "./git-index";

/**
 * As native `tempfile.c` does, remove the lock and temporary files a signal would strand, then
 * die by the same signal. SIGKILL cannot be caught, so it can still leave a lock, as in native.
 * Like native, the handlers are installed only when the first file is held, so a command that
 * never writes keeps the default signal disposition.
 */
export function removeHeldFilesOnSignal() {
  heldFiles.firstHold = installHandlers;
}

function installHandlers() {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.once(signal, () => {
      for (const path of heldFiles) removeQuietly(path);
      process.kill(process.pid, signal);
    });
}

function removeQuietly(path: string) {
  try {
    unlinkSync(path);
  } catch {
    // Already gone, or not ours to remove any more: the signal still ends the process.
  }
}
