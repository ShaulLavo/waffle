import type { KernelSystemInfo } from "../../core/filesystem.js"
import type { KernelClock } from "../kernel/kernel-clock.js"
import type { ProcfsSystem } from "../procfs-system.js"
import { PAGE_BYTES } from "../../memory/charges.js"
import { PID_MAX } from "../../proc/identity.js"

/** The most pages a wasm32 memory can have: its 32-bit index type addresses 65536 pages. */
const WASM32_MAX_PAGES = 65_536
/**
 * `MemTotal` when the page declares no shared-memory budget: 4 GiB, the most one wasm32 process
 * can map. It is a per-process limit, not the host's memory.
 */
const WASM32_ADDRESS_SPACE_BYTES = WASM32_MAX_PAGES * PAGE_BYTES

/**
 * Every procfs mount reads the kernel's clock and startup values. The libc profile queries
 * the same CPU count and release through `SYSTEM_INFO`.
 */
export function kernelProcfsSystem(
  clock: KernelClock,
  info: KernelSystemInfo,
  memoryBytes?: number,
): ProcfsSystem {
  return {
    clock,
    cpus: info.cpus,
    memoryBytes: memoryBytes ?? WASM32_ADDRESS_SPACE_BYTES,
    pidMax: PID_MAX,
    release: info.release,
  }
}
