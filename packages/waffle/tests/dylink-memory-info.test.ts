import { expect, test } from "bun:test";
import { createGroupMember } from "../group/member.js";
import { MEMBER_CELL_WORDS, PAGE_BYTES } from "../group/protocol.js";
import { decodeDylinkMemoryInfo, readDylinkMemoryInfo } from "../link/dylink.js";
import { inspectProfile } from "../link/metadata.js";
import { ExecutableFormatError } from "../proc/start-errno.js";

function encodeU32(value: number): number[] {
  const bytes: number[] = [];
  let remaining = value >>> 0;
  do {
    let byte = remaining & 0x7f;
    remaining >>>= 7;
    if (remaining !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (remaining !== 0);
  return bytes;
}

function wasmWithDylink(payload: readonly number[]): Uint8Array<ArrayBuffer> {
  const nameBytes = Array.from(new TextEncoder().encode("dylink.0"));
  const body = encodeU32(nameBytes.length).concat(nameBytes, payload);
  const custom = [0].concat(encodeU32(body.length), body);
  return new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0].concat(custom));
}

function createLooseMember() {
  const channel = new MessageChannel();
  const member = createGroupMember(
    {
      memory: new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true }),
      control: new SharedArrayBuffer(16 + 4 * 16),
      reply: new SharedArrayBuffer(MEMBER_CELL_WORDS * 4),
      port: channel.port2,
      index: 0,
      watches: 4,
      parallelism: 1,
      stackBytes: PAGE_BYTES,
    },
    { checkActive() {} },
  );
  return {
    member,
    dispose() {
      member.dispose();
      channel.port1.close();
    },
  };
}

test("readDylinkMemoryInfo decodes memory-info alone and alongside skipped subsections", () => {
  const single = new Uint8Array([1, 4, 16, 2, 1, 0]);
  expect(readDylinkMemoryInfo(single)).toEqual({
    memorySize: 16,
    memoryAlignment: 2,
    tableSize: 1,
    tableAlignment: 0,
  });

  const multiByte = encodeU32(0xffffffff).concat(encodeU32(31), encodeU32(300), encodeU32(31));
  const combined = new Uint8Array(
    [2, 1, 0, 1].concat(encodeU32(multiByte.length), multiByte, [4, 2, 0, 99, 5, 0]),
  );
  expect(readDylinkMemoryInfo(combined)).toEqual({
    memorySize: 0xffffffff,
    memoryAlignment: 31,
    tableSize: 300,
    tableAlignment: 31,
  });

  // High-bit subsection kind (0x80) is a single byte per spec; 5-byte padded LEB128 u32 is valid.
  const paddedMemorySize = [0x90, 0x80, 0x80, 0x80, 0x00]; // 16
  const paddedSub1Size = [0x88, 0x80, 0x80, 0x80, 0x00]; // 8
  const padded = new Uint8Array(
    [0x80, 1, 0x55, 1].concat(paddedSub1Size, paddedMemorySize, [2, 1, 0]),
  );
  expect(readDylinkMemoryInfo(padded)).toEqual({
    memorySize: 16,
    memoryAlignment: 2,
    tableSize: 1,
    tableAlignment: 0,
  });
});

test("readDylinkMemoryInfo throws captured TypeError even if global TypeError is replaced", () => {
  const OriginalTypeError = globalThis.TypeError;
  globalThis.TypeError = function FakeTypeError(): never {
    throw new Error("replacement TypeError must not be called");
  } as unknown as TypeErrorConstructor;
  try {
    let caught: unknown;
    try {
      readDylinkMemoryInfo(new Uint8Array([]));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OriginalTypeError);
    expect((caught as Error).message).toBe("dylink.0 lacks memory-info");
  } finally {
    globalThis.TypeError = OriginalTypeError;
  }
});

for (const [label, bytes, pattern] of [
  ["u32 overflow in subsection size", [1, 0x80, 0x80, 0x80, 0x80, 0x10], /u32 overflow/],
  ["u32 overflow in memorySize", [1, 8, 0x80, 0x80, 0x80, 0x80, 0x10, 0, 0, 0], /u32 overflow/],
  [
    "u32 overflow in tableAlignment",
    [1, 8, 16, 2, 0, 0x80, 0x80, 0x80, 0x80, 0x10],
    /u32 overflow/,
  ],
  ["truncated subsection size", [1, 0x80], /truncated binary/],
  ["truncated subsection past payload end", [1, 5, 16, 2, 0, 0], /truncated section/],
  [
    "truncated skipped subsection past payload end",
    [1, 4, 16, 2, 0, 0, 2, 4, 0],
    /truncated section/,
  ],
  ["truncated memory-info before following subsection", [1, 2, 16, 2, 2, 1, 0], /truncated binary/],
  [
    "duplicate subsection 1",
    [1, 4, 16, 2, 0, 0, 1, 4, 32, 2, 0, 0],
    /duplicate dylink\.0 memory-info/,
  ],
  ["trailing bytes inside subsection 1", [1, 5, 16, 2, 0, 0, 0], /unexpected trailing bytes/],
  ["memoryAlignment > 31", [1, 4, 16, 32, 0, 0], /alignment exponent exceeds wasm32/],
  ["tableAlignment > 31", [1, 4, 16, 2, 0, 32], /alignment exponent exceeds wasm32/],
  ["empty payload lacks memory-info", [], /dylink\.0 lacks memory-info/],
  ["only non-memory subsections", [2, 1, 0], /dylink\.0 lacks memory-info/],
] as const) {
  test(`readDylinkMemoryInfo rejects ${label} with TypeError`, () => {
    const payload = new Uint8Array(bytes);
    expect(() => readDylinkMemoryInfo(payload)).toThrow(TypeError);
    expect(() => readDylinkMemoryInfo(payload)).toThrow(pattern);
  });
}

test("decodeDylinkMemoryInfo rejects out-of-bounds slice indices", () => {
  const payload = new Uint8Array([16, 2, 0, 0]);
  const fail = (message: string): never => {
    throw new TypeError(message);
  };
  expect(() => decodeDylinkMemoryInfo(payload, -1, 4, fail)).toThrow("truncated section");
  expect(() => decodeDylinkMemoryInfo(payload, 3, 2, fail)).toThrow("truncated section");
  expect(() => decodeDylinkMemoryInfo(payload, 0, 5, fail)).toThrow("truncated section");
});

test("link/metadata inspectProfile delegates dylink.0 errors as ExecutableFormatError", () => {
  const cases: readonly [readonly number[], RegExp][] = [
    [[1, 4, 16, 2, 0, 0, 1, 4, 16, 2, 0, 0], /unsupported dylink\.0 subsection 1/],
    [[1, 4, 16, 32, 0, 0], /alignment exponent exceeds wasm32/],
    [[1, 5, 16, 2, 0, 0, 0], /unexpected trailing bytes/],
    [[1, 6, 16, 2, 0, 0], /truncated section/],
    [[1, 0x80, 0x80, 0x80, 0x80, 0x10], /u32 overflow/],
    [[2, 1, 0], /dylink\.0 lacks memory-info/],
  ];
  for (const [payload, pattern] of cases) {
    const bytes = wasmWithDylink(payload);
    expect(() => inspectProfile(bytes, "probe", true)).toThrow(ExecutableFormatError);
    expect(() => inspectProfile(bytes, "probe", true)).toThrow(pattern);
  }
});

test("group/member bindings rejects malformed dylink.0 payloads with TypeError", () => {
  const { member, dispose } = createLooseMember();
  try {
    const malformed: readonly [readonly number[], RegExp][] = [
      [[1, 4, 16, 2, 0, 0, 1, 4, 32, 2, 0, 0], /duplicate dylink\.0 memory-info/],
      [[1, 10, 16, 2, 0, 0], /truncated section/],
      [[1, 0x80, 0x80, 0x80, 0x80, 0x10], /u32 overflow/],
      [[1, 5, 16, 2, 0, 0, 0], /unexpected trailing bytes/],
      // Valid memory-info alongside a skipped subsection 2 reaches the member page-alignment check.
      [[2, 1, 0, 1, 4, 16, 17, 0, 0], /member data alignment exceeds a page/],
    ];
    for (const [payload, pattern] of malformed) {
      const module = new WebAssembly.Module(wasmWithDylink(payload));
      expect(() => member.bindings(module)).toThrow(TypeError);
      expect(() => member.bindings(module)).toThrow(pattern);
    }
  } finally {
    dispose();
  }
});
