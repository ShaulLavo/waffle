import type { KernelClock } from "../kernel/kernel-clock.js"
import type { ProcfsSystem } from "../procfs-system.js"
import { PAGE_BYTES } from "../../memory/charges.js"
import { PID_MAX } from "../../proc/identity.js"

/**
 * The release Waffle's libc reports: its `uname` (`libc-top-half/musl/src/misc/uname.c` in
 * Waffle's wasi-libc) fills a fixed placeholder, so `osrelease` names the same one to agree.
 */
const KERNEL_RELEASE = "0.0.0"
/**
 * The CPUs Waffle's libc reports: its `sysconf(_SC_NPROCESSORS_ONLN)`
 * (`libc-top-half/musl/src/conf/sysconf.c`) returns 1, so `/proc` reports one CPU to agree with
 * `nproc`.
 */
const LIBC_CPUS = 1
/** The most pages a wasm32 memory can have: its 32-bit index type addresses 65536 pages. */
const WASM32_MAX_PAGES = 65_536
/**
 * `MemTotal` when the page declares no shared-memory budget: 4 GiB, the most one wasm32 process
 * can map. It is a per-process limit, not the host's memory.
 */
const WASM32_ADDRESS_SPACE_BYTES = WASM32_MAX_PAGES * PAGE_BYTES

/**
 * What the kernel Worker's `/proc` reports machine-wide: `clock` and the facts fixed at start,
 * `memoryBytes` among them. The release and CPU count agree with what Waffle's libc reports.
 */
export function kernelProcfsSystem(clock: KernelClock, memoryBytes?: number): ProcfsSystem {
  return {
    clock,
    cpus: LIBC_CPUS,
    memoryBytes: memoryBytes ?? WASM32_ADDRESS_SPACE_BYTES,
    pidMax: PID_MAX,
    release: KERNEL_RELEASE,
  }
}
