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
      removeHeldFiles();
      process.kill(process.pid, signal);
    });
}

/**
 * Remove the held files newest first. A staging file is held after the lock that guards its
 * name, so it goes first: once the lock is gone, another command may create its own staging
 * file under that name.
 */
export function removeHeldFiles(remove: (path: string) => void = removeQuietly) {
  for (const path of Array.from(heldFiles).reverse()) remove(path);
}

function removeQuietly(path: string) {
  try {
    unlinkSync(path);
  } catch {
    // Already gone, or not ours to remove any more: the signal still ends the process.
  }
}
