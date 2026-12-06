import { expect, test } from "bun:test";
import { crc32 as zlibCrc32 } from "node:zlib";
import { crc32 } from "../src/git-crc32.ts";

test("matches the CRC-32 check value as a signed integer", () => {
  expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926 | 0);
  expect(crc32(new Uint8Array())).toBe(0);
});

test("matches zlib on random buffers and when continued from a seed", () => {
  let state = 0x9e3779b9;
  const next = () => {
    state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) ^ (state << 7);
    return state >>> 0;
  };
  for (let round = 0; round < 200; round++) {
    const bytes = Uint8Array.from({ length: next() % 4096 }, () => next() & 0xff);
    expect(crc32(bytes) >>> 0).toBe(zlibCrc32(bytes));
    const split = next() % (bytes.length + 1);
    const first = crc32(bytes.subarray(0, split));
    expect(crc32(bytes.subarray(split), first) >>> 0).toBe(zlibCrc32(bytes));
  }
});
