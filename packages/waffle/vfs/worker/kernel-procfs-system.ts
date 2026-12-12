import { Errno, VfsErrnoError } from "../errno.js"
import type { OwnedKernelInit } from "./protocol.js"
import type { KernelSystemInfo } from "../../core/filesystem.js"
import type { KernelClock } from "../kernel/kernel-clock.js"
import type { ProcfsSystem } from "../procfs-system.js"
import { PAGE_BYTES, WASM32_MAX_PAGES } from "../../memory/wasm-pages.js"
import { PID_MAX } from "../../proc/identity.js"

/**
 * `MemTotal` when the page declares no shared-memory budget: 4 GiB, the most one wasm32 process
 * can map. It is a per-process limit, not the host's memory.
 */
const WASM32_ADDRESS_SPACE_BYTES = WASM32_MAX_PAGES * PAGE_BYTES

export function validateKernelMemory({ memoryBytes, reservedBytes }: OwnedKernelInit): void {
  if (memoryBytes !== undefined && (!Number.isSafeInteger(memoryBytes) || memoryBytes <= 0))
    throw new VfsErrnoError(Errno.EINVAL, "The memory budget must be a positive byte count")
  if (reservedBytes === undefined) return
  if (
    memoryBytes === undefined ||
    !(reservedBytes instanceof BigUint64Array) ||
    !(reservedBytes.buffer instanceof SharedArrayBuffer) ||
    ("growable" in reservedBytes.buffer && reservedBytes.buffer.growable) ||
    reservedBytes.length !== 1 ||
    reservedBytes.buffer.byteLength !== BigUint64Array.BYTES_PER_ELEMENT
  )
    throw new VfsErrnoError(Errno.EINVAL, "Invalid memory reservation counter")
}

/**
 * Every procfs mount reads the kernel's clock and startup values. The libc profile queries
 * the same CPU count and release through `SYSTEM_INFO`.
 */
export function kernelProcfsSystem(
  clock: KernelClock,
  info: KernelSystemInfo,
  { memoryBytes, reservedBytes }: Pick<OwnedKernelInit, "memoryBytes" | "reservedBytes"> = {},
): ProcfsSystem {
  return {
    clock,
    cpus: info.cpus,
    memoryBytes: memoryBytes ?? WASM32_ADDRESS_SPACE_BYTES,
    reservedBytes: reservedBytes && (() => Number(Atomics.load(reservedBytes, 0))),
    pidMax: PID_MAX,
    release: info.release,
  }
}
