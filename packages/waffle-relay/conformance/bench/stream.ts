// Bench payload shared by the coordinator and the endpoint processes: a seeded 1 MiB block with the
// absolute offset stamped every 64 KiB, so a reordered or duplicated frame changes the digest while
// generating a frame stays a copy.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fillPayload } from "../support/payload.ts";

export const BLOCK = 1 << 20;
/** DATA payload size and stamp spacing. Every frame starts on a stamp. */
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

/** CPU seconds of the whole process and of its main thread (thread id = pid). */
export function processCpu(pid: number): { total: number; main: number } {
  const read = (file: string) => {
    const fields = readFileSync(file, "utf8").split(") ")[1]!.split(" ");
    return (Number(fields[11]) + Number(fields[12])) / 100;
  };
  return { total: read(`/proc/${pid}/stat`), main: read(`/proc/${pid}/task/${pid}/stat`) };
}
