import { atomicsLoad, atomicsStore, Int32ArrayConstructor } from "../proc/intrinsics/core.js"
import { isSharedArrayBuffer, sharedArrayBufferByteLength } from "../proc/intrinsics/host.js"

/** Hard cap on live PTYs per runtime root (<= 12.25 MiB worst-case owner queue memory). */
export const MAX_PTYS = 64
export const TTY_TABLE_SLOT_WORDS = 16
/** Keep the readiness slots cache-line aligned. The session-tagged group array follows them. */
export const TTY_GROUP_OFFSET = MAX_PTYS * TTY_TABLE_SLOT_WORDS * 4
export const TTY_TABLE_BYTES = TTY_GROUP_OFFSET + MAX_PTYS * 8

// Slot 0 words 12..14 hold the devfs mount boot timestamp (ns) under a seqlock.
// Stamped once by the filesystem owner (`SharedFilesystem.setTtyTable`, `VfsKernelWorkerHost`,
// or `DevfsDriver`) before the table is published to workers; `TtyTableWriter` never touches them.
const W_TABLE_BOOT_LO = 12
const W_TABLE_BOOT_HI = 13
const W_TABLE_BOOT_SEQ = 14
const bigInt = BigInt

export function checkedTtyTableWords(buffer: unknown): Int32Array {
  if (!isSharedArrayBuffer(buffer) || sharedArrayBufferByteLength(buffer) !== TTY_TABLE_BYTES) {
    throw new TypeError("invalid tty table shared buffer")
  }
  return new Int32ArrayConstructor(buffer)
}

export function readTtyTableBootTime(words: Int32Array): bigint {
  for (;;) {
    const before = atomicsLoad(words, W_TABLE_BOOT_SEQ)
    if ((before & 1) !== 0) continue
    const lo = bigInt(atomicsLoad(words, W_TABLE_BOOT_LO) >>> 0)
    const hi = bigInt(atomicsLoad(words, W_TABLE_BOOT_HI) >>> 0)
    const after = atomicsLoad(words, W_TABLE_BOOT_SEQ)
    if (before === after) return (hi << 32n) | lo
  }
}

/**
 * Stamp an unstamped (`0n`) `TtyTable` buffer once with its mounted devfs boot timestamp under its
 * seqlock; accept an already-matching buffer without writing; reject a foreign-mount timestamp.
 */
export function stampTtyTableBootTimeOnce(buffer: SharedArrayBuffer, timeNs: bigint): void {
  if (timeNs <= 0n) throw new RangeError("devfs boot timestamp must be positive")
  const words = checkedTtyTableWords(buffer)
  const current = readTtyTableBootTime(words)
  if (current === timeNs) return
  if (current !== 0n) {
    throw new RangeError("TTY table boot timestamp does not match devfs mount")
  }
  const seq = atomicsLoad(words, W_TABLE_BOOT_SEQ)
  atomicsStore(words, W_TABLE_BOOT_SEQ, (seq + 1) | 0)
  atomicsStore(words, W_TABLE_BOOT_LO, Number(timeNs & 0xffff_ffffn) | 0)
  atomicsStore(words, W_TABLE_BOOT_HI, Number((timeNs >> 32n) & 0xffff_ffffn) | 0)
  atomicsStore(words, W_TABLE_BOOT_SEQ, (seq + 2) | 0)
}
