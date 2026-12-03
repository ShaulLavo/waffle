import { existsSync, readFileSync } from "node:fs";

/**
 * The process id recorded in `path`, or undefined while the file is missing or still empty.
 *
 * A writer creates the file before it writes the number, so a reader can see an empty file.
 * `Number("")` is 0, and signalling pid 0 (or -0) reaches the caller's whole process group.
 * Only a positive integer above 1 is ever returned.
 */
export function readPidFile(path: string): number | undefined {
  if (!existsSync(path)) return undefined;
  const pid = Number(readFileSync(path, "utf8").trim());
  return Number.isSafeInteger(pid) && pid > 1 ? pid : undefined;
}

/** Waits until `path` holds a complete process id and returns it. */
export async function waitForPidFile(path: string, ms: number): Promise<number> {
  const deadline = Date.now() + ms;
  for (;;) {
    const pid = readPidFile(path);
    if (pid !== undefined) return pid;
    if (Date.now() >= deadline) throw Error(`no process id in ${path}`);
    await Bun.sleep(10);
  }
}
