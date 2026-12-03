import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { crc32 as zlibCrc32 } from "node:zlib";
import { VfsEngine } from "../vfs/index.js";
import { DiskfsDriver, FaultingMemoryDisk, crc32 } from "../vfs/diskfs/index.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

// Byte pattern shared with the fixed answers below: byte i is (i * 31 + 7) & 0xff.
function pattern(length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => (i * 31 + 7) & 0xff);
}

// zlib.crc32 of pattern(n) for n = 0..23: every tail length 0-7 after 0, 8 and 16 body bytes.
const PATTERN_PREFIX_CRCS = [
  0x00000000, 0x4c667a2e, 0xdc9501c5, 0x3f66f9ac, 0x4782c3f6, 0xf22ae8fd, 0x29248900, 0x3e483922,
  0xa7560428, 0xca12fefe, 0x72c21f0b, 0x1dcab80b, 0x2710e162, 0xb64e57ac, 0x1d0e3443, 0x8f77fabb,
  0x0636a895, 0x71b8d951, 0x3acb8367, 0x575d14d6, 0xd1e35095, 0x9bba4b90, 0x3c9734ea, 0x2e87f0c5,
];
// zlib.crc32 of pattern(4096 + 16).subarray(s, s + 4096) for s = 0..7.
const PATTERN_BLOCK_CRCS = [
  0x5d1c4ee3, 0x97dc0b3a, 0xf011931e, 0xbf1cea25, 0x96503c69, 0x97c9eff1, 0xf1145f45, 0x4e17a512,
];

function xorshift(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
}

describe("diskfs CRC-32", () => {
  test("matches the standard and zlib known answers", () => {
    expect(crc32(enc.encode("123456789"))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array(0))).toBe(0);
    expect(crc32(enc.encode("123456789"), 4, 4)).toBe(0);
    expect(crc32(enc.encode("The quick brown fox jumps over the lazy dog"))).toBe(0x414fa339);
    expect(crc32(new Uint8Array(4096))).toBe(0xc71c0011);
    expect(crc32(new Uint8Array(4096).fill(0xff))).toBe(0xf154670a);
    const bytes = pattern(PATTERN_PREFIX_CRCS.length);
    PATTERN_PREFIX_CRCS.forEach((expected, length) => {
      expect(crc32(bytes, 0, length)).toBe(expected);
      expect(crc32(bytes.subarray(0, length))).toBe(expected);
    });
  });

  test("4 KiB blocks read through unaligned views and offsets match zlib", () => {
    const backing = pattern(4096 + 16);
    PATTERN_BLOCK_CRCS.forEach((expected, start) => {
      expect(crc32(backing, start, start + 4096)).toBe(expected);
      const view = backing.subarray(start, start + 4096);
      expect(view.byteOffset).toBe(start);
      expect(crc32(view)).toBe(expected);
    });
  });

  test("random slices agree with node:zlib for every start alignment and tail length", () => {
    const next = xorshift(0x9e3779b9);
    const backing = Uint8Array.from({ length: 2 * 4096 + 64 }, () => next() & 0xff);
    let cases = 0;
    for (let start = 0; start < 16; start++) {
      for (let length = 0; length <= 96; length++) {
        const view = backing.subarray(start, start + length);
        expect(crc32(backing, start, start + length)).toBe(zlibCrc32(view));
        cases++;
      }
    }
    for (let round = 0; round < 64; round++) {
      const start = next() % 64;
      const length = round < 32 ? 4096 : 4092 + (next() % 4104);
      const view = backing.subarray(start, start + length);
      expect(crc32(view)).toBe(zlibCrc32(view));
      cases++;
    }
    expect(cases).toBe(16 * 97 + 64);
  });
});

// A volume whose every checksum came from the slice-by-4 implementation this file replaced.
// The child process swaps that implementation in through mock.module, writes and syncs a
// volume, and prints its durable image; this process reopens it with the current crc32.
interface VolumeImage {
  readonly crcCalls: number;
  readonly meta: readonly [string, string];
  readonly blocks: readonly (readonly [number, number, string])[];
}

const PREVIOUS_CRC32 = `
  const CRC_T0 = new Uint32Array(256), CRC_T1 = new Uint32Array(256);
  const CRC_T2 = new Uint32Array(256), CRC_T3 = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let crc = i;
    for (let bit = 0; bit < 8; bit++) crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    CRC_T0[i] = crc >>> 0;
  }
  for (let i = 0; i < 256; i++) {
    const c1 = (CRC_T0[CRC_T0[i] & 0xff] ^ (CRC_T0[i] >>> 8)) >>> 0;
    const c2 = (CRC_T0[c1 & 0xff] ^ (c1 >>> 8)) >>> 0;
    const c3 = (CRC_T0[c2 & 0xff] ^ (c2 >>> 8)) >>> 0;
    CRC_T1[i] = c1; CRC_T2[i] = c2; CRC_T3[i] = c3;
  }
  let crcCalls = 0;
  function previousCrc32(bytes, start = 0, end = bytes.byteLength) {
    crcCalls++;
    let crc = 0xffffffff;
    let i = start;
    const end4 = end - 3;
    while (i < end4) {
      const b0 = (crc ^ bytes[i]) & 0xff;
      const b1 = ((crc >>> 8) ^ bytes[i + 1]) & 0xff;
      const b2 = ((crc >>> 16) ^ bytes[i + 2]) & 0xff;
      const b3 = ((crc >>> 24) ^ bytes[i + 3]) & 0xff;
      crc = (CRC_T3[b0] ^ CRC_T2[b1] ^ CRC_T1[b2] ^ CRC_T0[b3]) >>> 0;
      i += 4;
    }
    while (i < end) {
      crc = CRC_T0[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
      i++;
    }
    return (crc ^ 0xffffffff) >>> 0;
  }
`;

const SMALL_FILE_COUNT = 72;
const BIG_FILE_SIZES = [4095, 4096, 4097, 3 * 4096 + 5, 64 * 1024 + 3];

function fileBytes(seed: number, length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => (i * 131 + seed * 17 + (i >>> 8)) & 0xff);
}

function writeVolumeWithPreviousCrc(): VolumeImage {
  const crcURL = new URL("../vfs/diskfs/crc32.ts", import.meta.url).pathname;
  const diskfsURL = new URL("../vfs/diskfs/index.ts", import.meta.url).href;
  const vfsURL = new URL("../vfs/index.ts", import.meta.url).href;
  const script = `
    import { mock } from "bun:test";
    ${PREVIOUS_CRC32}
    const current = await import(${JSON.stringify(crcURL)});
    mock.module(${JSON.stringify(crcURL)}, () => ({ ...current, crc32: previousCrc32 }));
    const { DiskfsDriver, FaultingMemoryDisk } = await import(${JSON.stringify(diskfsURL)});
    const { VfsEngine } = await import(${JSON.stringify(vfsURL)});
    const enc = new TextEncoder();
    const fileBytes = ${fileBytes.toString()};
    crcCalls = 0;
    const disk = new FaultingMemoryDisk();
    const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true });
    const vfs = new VfsEngine();
    await vfs.mount({ at: "/", driver });
    const root = await vfs.openRoot("/");
    await root.mkdir(enc.encode("src/deep/tree"), { recursive: true });
    for (let i = 0; i < ${SMALL_FILE_COUNT}; i++) {
      const fd = await root.open(enc.encode("src/deep/small-file-with-a-long-name-" + i + ".txt"), { access: "write", create: true });
      await fd.write(fileBytes(i, (i * 37) % 301));
      await fd.close();
      if (i % 24 === 23) await root.sync();
    }
    for (const [index, size] of ${JSON.stringify(BIG_FILE_SIZES)}.entries()) {
      const fd = await root.open(enc.encode("src/deep/tree/big-" + size + ".bin"), { access: "write", create: true });
      await fd.write(fileBytes(1000 + index, size));
      await fd.close();
    }
    await root.symlink(enc.encode("deep/tree/big-4096.bin"), enc.encode("src/link"));
    await root.unlink(enc.encode("src/deep/small-file-with-a-long-name-0.txt"));
    await root.sync();
    await root.close();
    await driver.release();
    const image = disk.cloneAfterCrash();
    const b64 = (bytes) => Buffer.from(bytes).toString("base64");
    const blocks = [];
    for (const [extent, map] of image.durableExtents) {
      for (const [block, bytes] of map) blocks.push([extent, block, b64(bytes)]);
    }
    process.stdout.write(JSON.stringify({ crcCalls, meta: [b64(image.durableMeta[0]), b64(image.durableMeta[1])], blocks }));
  `;
  const output = execFileSync(process.execPath, ["--eval", script], {
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(output) as VolumeImage;
}

async function loadImage(image: VolumeImage): Promise<FaultingMemoryDisk> {
  const disk = new FaultingMemoryDisk();
  const extents = new Set(image.blocks.map(([extent]) => extent));
  for (const extent of extents) await disk.provisionExtent(extent);
  for (const [extent, block, bytes] of image.blocks) {
    await disk.write({ extent, block }, Buffer.from(bytes, "base64"));
  }
  disk.overwriteDurableMeta(0, Buffer.from(image.meta[0], "base64"));
  disk.overwriteDurableMeta(1, Buffer.from(image.meta[1], "base64"));
  return disk;
}

function smallName(i: number): Uint8Array {
  return enc.encode(`src/deep/small-file-with-a-long-name-${i}.txt`);
}

async function expectVolumeContents(driver: DiskfsDriver, extra: Uint8Array | null): Promise<void> {
  const vfs = new VfsEngine();
  await vfs.mount({ at: "/", driver });
  const root = await vfs.openRoot("/");
  for (let i = 1; i < SMALL_FILE_COUNT; i++) {
    expect((await root.readFile(smallName(i))).bytes).toEqual(fileBytes(i, (i * 37) % 301));
  }
  await expect(root.readFile(smallName(0))).rejects.toThrow();
  for (const [index, size] of BIG_FILE_SIZES.entries()) {
    const path = enc.encode(`src/deep/tree/big-${size}.bin`);
    expect((await root.readFile(path)).bytes).toEqual(fileBytes(1000 + index, size));
  }
  expect(dec.decode(await root.readlink(enc.encode("src/link")))).toBe("deep/tree/big-4096.bin");
  expect((await root.readFile(enc.encode("src/link"))).bytes).toEqual(fileBytes(1001, 4096));
  if (extra) expect((await root.readFile(enc.encode("src/new.bin"))).bytes).toEqual(extra);
  await root.close();
}

describe("diskfs CRC-32 volume compatibility", () => {
  test("a volume checksummed by the previous slice-by-4 code reopens, verifies and accepts writes", async () => {
    const image = writeVolumeWithPreviousCrc();
    expect(image.crcCalls).toBeGreaterThan(100);
    expect(image.blocks.length).toBeGreaterThan(30);

    const disk = await loadImage(image);
    const driver = await DiskfsDriver.open(disk);
    const scrub = await driver.collectGarbage({ verifyDataCrc: true });
    expect(scrub.dataBlocksVerified).toBeGreaterThan(20);
    await expectVolumeContents(driver, null);

    const vfs = new VfsEngine();
    await vfs.mount({ at: "/", driver });
    const root = await vfs.openRoot("/");
    const extra = fileBytes(7, 2 * 4096 + 3);
    const fd = await root.open(enc.encode("src/new.bin"), { access: "write", create: true });
    await fd.write(extra);
    await fd.close();
    await root.sync();
    await root.close();
    await driver.release();

    const reopened = await DiskfsDriver.open(disk.cloneAfterCrash());
    const rescrub = await reopened.collectGarbage({ verifyDataCrc: true });
    expect(rescrub.dataBlocksVerified).toBeGreaterThan(scrub.dataBlocksVerified);
    await expectVolumeContents(reopened, extra);
    await reopened.release();
  });
});
