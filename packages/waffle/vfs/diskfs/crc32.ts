const CRC_TABLES = buildCrcTables();
const CRC_T0 = CRC_TABLES[0]!;
const CRC_T1 = CRC_TABLES[1]!;
const CRC_T2 = CRC_TABLES[2]!;
const CRC_T3 = CRC_TABLES[3]!;
const CRC_T4 = CRC_TABLES[4]!;
const CRC_T5 = CRC_TABLES[5]!;
const CRC_T6 = CRC_TABLES[6]!;
const CRC_T7 = CRC_TABLES[7]!;

function buildCrcTables(): readonly Uint32Array[] {
  const tables = Array.from({ length: 8 }, () => new Uint32Array(256));
  const t0 = tables[0]!;
  for (let i = 0; i < 256; i++) {
    let crc = i;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
    t0[i] = crc >>> 0;
  }
  for (let k = 1; k < 8; k++) {
    const prev = tables[k - 1]!;
    const cur = tables[k]!;
    for (let i = 0; i < 256; i++) cur[i] = (t0[prev[i]! & 0xff]! ^ (prev[i]! >>> 8)) >>> 0;
  }
  return tables;
}

/** Standard CRC-32/ISO-HDLC over a byte slice using slice-by-8 lookup (Spec Section 6). */
export function crc32(bytes: Uint8Array, start = 0, end = bytes.byteLength): number {
  let crc = 0xffffffff;
  let i = start;
  const end8 = end - 7;
  while (i < end8) {
    const lo =
      crc ^ (bytes[i]! | (bytes[i + 1]! << 8) | (bytes[i + 2]! << 16) | (bytes[i + 3]! << 24));
    crc =
      (CRC_T7[lo & 0xff]! ^
        CRC_T6[(lo >>> 8) & 0xff]! ^
        CRC_T5[(lo >>> 16) & 0xff]! ^
        CRC_T4[lo >>> 24]! ^
        CRC_T3[bytes[i + 4]!]! ^
        CRC_T2[bytes[i + 5]!]! ^
        CRC_T1[bytes[i + 6]!]! ^
        CRC_T0[bytes[i + 7]!]!) >>>
      0;
    i += 8;
  }
  while (i < end) {
    crc = CRC_T0[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
    i++;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_IV = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

function compressSha256Block(
  state: Uint32Array,
  block: Uint8Array,
  offset: number,
  w: Uint32Array,
): void {
  for (let i = 0; i < 16; i++) {
    const p = offset + i * 4;
    w[i] = ((block[p]! << 24) | (block[p + 1]! << 16) | (block[p + 2]! << 8) | block[p + 3]!) >>> 0;
  }
  for (let i = 16; i < 64; i++) {
    const w15 = w[i - 15]!;
    const w2 = w[i - 2]!;
    const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
    const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
    w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
  }
  let a = state[0]!;
  let b = state[1]!;
  let c = state[2]!;
  let d = state[3]!;
  let e = state[4]!;
  let f = state[5]!;
  let g = state[6]!;
  let h = state[7]!;
  for (let i = 0; i < 64; i++) {
    const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
    const ch = (e & f) ^ (~e & g);
    const t1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
    const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const t2 = (s0 + maj) >>> 0;
    h = g;
    g = f;
    f = e;
    e = (d + t1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) >>> 0;
  }
  state[0] = (state[0]! + a) >>> 0;
  state[1] = (state[1]! + b) >>> 0;
  state[2] = (state[2]! + c) >>> 0;
  state[3] = (state[3]! + d) >>> 0;
  state[4] = (state[4]! + e) >>> 0;
  state[5] = (state[5]! + f) >>> 0;
  state[6] = (state[6]! + g) >>> 0;
  state[7] = (state[7]! + h) >>> 0;
}

/**
 * Streaming FIPS 180-4 SHA-256 hasher (chunk-boundary-independent, cloneable for op rollback).
 *
 * Why inline instead of a library / Web Crypto:
 * - `@waffle-os/runtime` ships with zero runtime npm dependencies to protect the 19.5 KiB core
 *   bundle ceiling and browser-worker portability.
 * - Web Crypto `SubtleCrypto.digest()` is one-shot async (no incremental `update()` or `clone()`
 *   state snapshots for synchronous rollback of failed FileStage appends).
 * - Node `crypto.createHash` is unavailable in browser Workers and lacks portable `clone()`.
 */
export class Sha256Hasher {
  private readonly state = new Uint32Array(SHA256_IV);
  private readonly buf = new Uint8Array(64);
  private readonly work = new Uint32Array(64);
  private bufLen = 0;
  private totalBytes = 0n;

  update(bytes: Uint8Array): this {
    this.totalBytes += BigInt(bytes.byteLength);
    let pos = 0;
    if (this.bufLen > 0) {
      const take = Math.min(64 - this.bufLen, bytes.byteLength);
      this.buf.set(bytes.subarray(0, take), this.bufLen);
      this.bufLen += take;
      pos += take;
      if (this.bufLen === 64) {
        compressSha256Block(this.state, this.buf, 0, this.work);
        this.bufLen = 0;
      }
    }
    while (pos + 64 <= bytes.byteLength) {
      compressSha256Block(this.state, bytes, pos, this.work);
      pos += 64;
    }
    if (pos < bytes.byteLength) {
      this.buf.set(bytes.subarray(pos), 0);
      this.bufLen = bytes.byteLength - pos;
    }
    return this;
  }

  clone(): Sha256Hasher {
    const copy = new Sha256Hasher();
    copy.state.set(this.state);
    copy.buf.set(this.buf);
    copy.bufLen = this.bufLen;
    copy.totalBytes = this.totalBytes;
    return copy;
  }

  /** Compute final 32-byte digest without mutating this hasher's streaming state. */
  digest(): Uint8Array {
    const snapState = new Uint32Array(this.state);
    const pad = new Uint8Array(this.bufLen < 56 ? 64 : 128);
    pad.set(this.buf.subarray(0, this.bufLen), 0);
    pad[this.bufLen] = 0x80;
    const bitLen = this.totalBytes * 8n;
    const view = new DataView(pad.buffer);
    view.setBigUint64(pad.byteLength - 8, bitLen, false);
    const w = new Uint32Array(64);
    for (let off = 0; off < pad.byteLength; off += 64) {
      compressSha256Block(snapState, pad, off, w);
    }
    const out = new Uint8Array(32);
    const outView = new DataView(out.buffer);
    for (let i = 0; i < 8; i++) outView.setUint32(i * 4, snapState[i]!, false);
    return out;
  }
}
