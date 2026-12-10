import { EINVAL } from "./control/errno.js";
import { FilesystemError } from "./filesystem.js";

/**
 * The runtime band: descriptors the in-realm runtime holds for itself (its cached root and preopen
 * directories), numbered from `RUNTIME_FD_BASE` up, past every guest-reachable fd, so a guest's
 * lowest-free open, `dup2`, `close` or `closefrom` never lands on one. The kernel allocates them
 * for `OpenFlagBit.RUNTIME`; they have no shared slot-table cell, stay out of the kernel's entry
 * listings and fork copies, and are close-on-exec.
 */
export const RUNTIME_FD_BASE = 4096;
/** The first number preopens take: libc discovers them upward from here, past stdio. */
export const FIRST_PREOPEN_FD = 3;
/** How many runtime-band descriptors a process may hold. */
export const RUNTIME_FD_COUNT = 1024;

/** Whether `fd` is in the runtime band, which no guest descriptor table binds. */
export function isRuntimeFd(fd: number): boolean {
  return fd >= RUNTIME_FD_BASE;
}

/** A descriptor binding's number and the index of the description it names. */
export interface SlotTargetBinding {
  readonly fd: number;
  readonly reference: number;
}

/**
 * The fd each cloned kernel description lands at in a new process: the first binding that names
 * it, so its kernel slot number is already its descriptor number. Every clone must be named: a
 * description no binding names would sit at a number the child could adopt, list in `/proc` and
 * pass to its own children, so it fails `EINVAL`.
 */
export function slotTargets(
  bindings: readonly SlotTargetBinding[],
  references: readonly number[],
): number[] {
  const firstFd = new Map<number, number>();
  for (const binding of bindings) {
    if (!firstFd.has(binding.reference)) firstFd.set(binding.reference, binding.fd);
  }
  return references.map((reference) => {
    const fd = firstFd.get(reference);
    if (fd === undefined) {
      throw new FilesystemError(EINVAL, `kernel description ${reference} has no binding`);
    }
    return fd;
  });
}
