import { expect, test, setDefaultTimeout } from "bun:test";
import { TestVfs } from "./vfs-test-fs.js";
import { MAX_FILE_SIZE } from "../vfs/types.js";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

const MiB = 1024 * 1024;

test("large files cross multiple 16 MiB boundaries and survive truncation and rewrite", () => {
  const fs = new TestVfs();
  try {
    const bytes = new Uint8Array(48 * MiB);
    bytes[0] = 17;
    bytes[16 * MiB] = 23;
    bytes[32 * MiB] = 27;
    bytes[bytes.length - 1] = 29;
    fs.writeFile("/large", bytes);
    const handle = fs.lookupHandle("/large");
    if (handle === undefined) throw new Error("file not found");
    fs.retain(handle);
    const actual = new Uint8Array(bytes.length);
    expect(fs.read(handle, [actual], 0)).toBe(bytes.length);
    expect(Buffer.from(actual).equals(Buffer.from(bytes))).toBe(true);
    fs.release(handle);
    fs.writeFile("/large", bytes.subarray(0, 1));
    expect(fs.readFile("/large")).toEqual(new Uint8Array([17]));
    fs.writeFile("/large", bytes);
    expect(fs.remove("/large")).toBe(true);
    expect(fs.readFile("/large")).toBeUndefined();
  } finally {
    fs.close();
  }
});

test("oversized growth returns EFBIG and leaves the file usable", () => {
  const fs = new TestVfs();
  try {
    fs.writeFile("/file", new Uint8Array([7]));
    const handle = fs.lookupHandle("/file");
    if (handle === undefined) throw new Error("file not found");
    expect(fs.resize(handle, Number(MAX_FILE_SIZE + 1n), true)).toBe(22);
    expect(fs.readFile("/file")).toEqual(new Uint8Array([7]));
  } finally {
    fs.close();
  }
});
