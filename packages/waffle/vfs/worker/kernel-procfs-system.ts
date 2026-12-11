import type { KernelClock } from "../kernel/kernel-clock.js"
import type { ProcfsSystem } from "../procfs-system.js"
import { PAGE_BYTES } from "../../memory/charges.js"
import { KERNEL_FIFO_HOLDER_PID } from "../../proc/identity.js"

/**
 * The release Waffle's libc reports: its `uname` (`libc-top-half/musl/src/misc/uname.c` in
 * Waffle's wasi-libc) fills a fixed placeholder, so `osrelease` names the same one to agree.
 */
const KERNEL_RELEASE = "0.0.0"
/** The most pages a wasm32 memory can have: its 32-bit index type addresses 65536 pages. */
const WASM32_MAX_PAGES = 65_536
/**
 * `MemTotal` when the page declares no shared-memory budget: 4 GiB, the most one wasm32 process
 * can map. It is a per-process limit, not the host's memory.
 */
const WASM32_ADDRESS_SPACE_BYTES = WASM32_MAX_PAGES * PAGE_BYTES

/**
 * What the kernel Worker's `/proc` reports machine-wide: `clock`, the browser's CPU count and
 * the facts fixed at start, `memoryBytes` among them.
 */
export function kernelProcfsSystem(clock: KernelClock, memoryBytes?: number): ProcfsSystem {
  const cpus = globalThis.navigator?.hardwareConcurrency
  return {
    clock,
    cpus: typeof cpus === "number" && Number.isSafeInteger(cpus) && cpus > 0 ? cpus : 1,
    memoryBytes: memoryBytes ?? WASM32_ADDRESS_SPACE_BYTES,
    // Pids stop below the FIFO holder's, so it is one past the largest.
    pidMax: KERNEL_FIFO_HOLDER_PID,
    release: KERNEL_RELEASE,
  }
}
