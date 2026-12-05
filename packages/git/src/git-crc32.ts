/**
 * CRC-32 (reflected polynomial 0xEDB88320) for the pack index isomorphic-git builds.
 * The patched isomorphic-git imports it in place of crc-32. `buf` returns the signed
 * 32-bit value, as crc-32 1.2.2's `buf` does; callers take `>>> 0` of it.
 */
const table = Int32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value;
});

export function crc32(bytes: Uint8Array, seed = 0): number {
  let crc = ~seed;
  for (const byte of bytes) crc = table[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return ~crc;
}

export default { buf: crc32 };
