// Bench payload shared by the coordinator and the endpoint processes: a seeded 1 MiB block with the
// absolute offset stamped every 64 KiB, so a reordered or duplicated frame changes the digest while
// generating a frame stays a copy.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fillPayload } from "../support/payload.ts";

export const BLOCK = 1 << 20;
/** Maximum DATA payload size and spacing between absolute-offset stamps. */
export const FRAME = 65536;

export function benchBlock(seed: number): Uint8Array {
  return fillPayload(seed, 0, new Uint8Array(BLOCK));
}

/** Writes the payload for absolute `offset` (a multiple of FRAME) into `target`. */
export function benchFrame(block: Uint8Array, offset: number, target: Uint8Array): void {
  const start = offset % BLOCK;
  target.set(block.subarray(start, start + target.length));
  if (target.length >= 8)
    new DataView(target.buffer, target.byteOffset, target.byteLength).setFloat64(0, offset);
}

/** SHA-256 of a whole bench stream, computed before the measured interval. */
export function benchDigest(seed: number, length: number): string {
  const block = benchBlock(seed);
  const hash = createHash("sha256");
  const frame = new Uint8Array(FRAME);
  for (let offset = 0; offset < length; offset += FRAME) {
    const view = frame.subarray(0, Math.min(FRAME, length - offset));
    benchFrame(block, offset, view);
    hash.update(view);
  }
  return hash.digest("hex");
}

/** On-CPU seconds of one thread, from schedstat in nanoseconds (stat counts 10 ms ticks). */
function threadCpu(pid: number, tid: string | number): number {
  return Number(readFileSync(`/proc/${pid}/task/${tid}/schedstat`, "utf8").split(" ")[0]) / 1e9;
}

/**
 * On-CPU seconds of the main thread (thread id = pid) and of every live thread. A thread that
 * exits between the listing and its read is skipped; the endpoints' and servers' threads live for
 * the whole run.
 */
export function processCpu(pid: number): { total: number; main: number } {
  let total = 0;
  for (const tid of readdirSync(`/proc/${pid}/task`)) {
    try {
      total += threadCpu(pid, tid);
    } catch {
      // The thread exited after the listing.
    }
  }
  return { total, main: threadCpu(pid, pid) };
}
