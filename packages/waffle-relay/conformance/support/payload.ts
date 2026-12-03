// Offset-sensitive payloads. Byte i of trial `seed` depends on both, with no short period, so a
// reordered, duplicated or dropped chunk changes the digest and fails the byte-by-byte check.
import { createHash, randomInt } from "node:crypto";

/** Fills `target` with the trial's bytes starting at absolute `offset`. Also runs in a page. */
export function fillPayload(seed: number, offset: number, target: Uint8Array): Uint8Array {
  for (let i = 0; i < target.length; i++) {
    const at = offset + i;
    let x = (Math.floor(at / 4) ^ Math.imul(seed, 0x9e3779b1)) >>> 0;
    x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0;
    x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
    x = (x ^ (x >>> 16)) >>> 0;
    target[i] = (x >>> ((at & 3) * 8)) & 0xff;
  }
  return target;
}

export function payload(seed: number, length: number, offset = 0): Uint8Array {
  return fillPayload(seed, offset, new Uint8Array(length));
}

export function newSeed(): number {
  return randomInt(1, 0x7fffffff);
}

export function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** SHA-256 of a whole trial without materializing it. */
export function payloadDigest(seed: number, length: number): string {
  const hash = createHash("sha256");
  const chunk = new Uint8Array(1 << 20);
  for (let offset = 0; offset < length; offset += chunk.length) {
    const size = Math.min(chunk.length, length - offset);
    hash.update(fillPayload(seed, offset, chunk.subarray(0, size)));
  }
  return hash.digest("hex");
}

/** Checks received bytes against the trial in order; returns the first wrong offset or -1. */
export class PayloadCheck {
  received = 0;
  firstMismatch = -1;
  private scratch = new Uint8Array(65536);
  constructor(readonly seed: number) {}
  push(bytes: Uint8Array): void {
    if (this.scratch.length < bytes.length) this.scratch = new Uint8Array(bytes.length);
    const expected = fillPayload(this.seed, this.received, this.scratch.subarray(0, bytes.length));
    if (this.firstMismatch < 0)
      for (let i = 0; i < bytes.length; i++)
        if (bytes[i] !== expected[i]) {
          this.firstMismatch = this.received + i;
          break;
        }
    this.received += bytes.length;
  }
}
