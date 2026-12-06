import { expect, spyOn, test } from "bun:test";
import {
  INTERRUPT_INTERVAL,
  INTERRUPT_POLICY,
  interruptTransformId,
} from "../interrupt/admitted-store.js";
import {
  INTERRUPT_INTERVAL as REWRITER_INTERVAL,
  INTERRUPT_POLICY as REWRITER_POLICY,
  INTERRUPT_REWRITER_REVISION,
} from "../interrupt/rewriter-internal.js";
import { rewriteInterrupts } from "../interrupt/rewriter.js";
import { inspectProfile } from "../link/metadata.js";
import { decodeWasmLimits, parseModuleMemory, type WasmLimits } from "../memory/declarations.js";
import { pages, SharedMemoryAdmissionError } from "../memory/reservations.js";
import { ExecutableFormatError } from "../proc/start-errno.js";

const WASM_HEADER = [0, 97, 115, 109, 1, 0, 0, 0];

function lebU32(value: number): number[] {
  const out: number[] = [];
  let remaining = value;
  do {
    const byte = remaining & 0x7f;
    remaining >>>= 7;
    out.push(remaining > 0 ? byte | 0x80 : byte);
  } while (remaining > 0);
  return out;
}

function encodeName(label: string): number[] {
  const encoded = Array.from(new TextEncoder().encode(label));
  return lebU32(encoded.length).concat(encoded);
}

function encodeVec(items: readonly (readonly number[])[]): number[] {
  return lebU32(items.length).concat(...items);
}

function encodeSection(id: number, body: readonly number[]): number[] {
  return [id].concat(lebU32(body.length), body);
}

function buildModule(...sections: readonly (readonly number[])[]): Uint8Array<ArrayBuffer> {
  return new Uint8Array(WASM_HEADER.concat(...sections));
}

function encodeImport(ns: string, field: string, descriptor: readonly number[]): number[] {
  return encodeName(ns).concat(encodeName(field), descriptor);
}

function buildCoreWithMemoryLimits(memoryLimits: readonly number[]): Uint8Array<ArrayBuffer> {
  return buildModule(encodeSection(4, [1, 0x70, 0, 1]), encodeSection(5, [1].concat(memoryLimits)));
}

function buildRelocatableSide(
  tableLimits: readonly number[],
  memoryLimits: readonly number[],
): Uint8Array<ArrayBuffer> {
  const dylinkPayload = encodeName("dylink.0").concat([1, 4, 0, 0, 0, 0]);
  const importsSection = encodeVec([
    encodeImport("env", "__indirect_function_table", [1, 0x70].concat(tableLimits)),
    encodeImport("env", "memory", [2].concat(memoryLimits)),
    encodeImport("env", "__stack_pointer", [3, 0x7f, 1]),
  ]);
  return buildModule(encodeSection(0, dylinkPayload), encodeSection(2, importsSection));
}

function buildLoopModule(): Uint8Array<ArrayBuffer> {
  // Exported `spin(n: i32)` loops `n` times so checkpoint cadence is directly observable.
  const typeSection = encodeSection(1, encodeVec([[0x60, 1, 0x7f, 0]]));
  const funcSection = encodeSection(3, encodeVec([[0]]));
  const exportSection = encodeSection(7, encodeVec([encodeName("spin").concat([0, 0])]));
  const body = [
    0x00, // 0 locals
    0x03,
    0x40, // loop
    0x20,
    0x00, // local.get 0
    0x41,
    0x01, // i32.const 1
    0x6b, // i32.sub
    0x22,
    0x00, // local.tee 0
    0x0d,
    0x00, // br_if 0
    0x0b, // end loop
    0x0b, // end func
  ];
  const codeSection = encodeSection(10, encodeVec([lebU32(body.length).concat(body)]));
  return buildModule(typeSection, funcSection, exportSection, codeSection);
}

test("decodeWasmLimits decodes flags 0..3 and runs validateFlags before reading bounds", () => {
  const readFrom = (values: readonly number[]) => {
    let cursor = 0;
    return () => {
      const value = values[cursor++];
      if (value === undefined) throw new RangeError("truncated u32 stream");
      return value;
    };
  };

  const cases: readonly [readonly number[], WasmLimits][] = [
    [[0, 2], { flags: 0, initial: 2, maximum: undefined, shared: false }],
    [[1, 2, 8], { flags: 1, initial: 2, maximum: 8, shared: false }],
    [[2, 3], { flags: 2, initial: 3, maximum: undefined, shared: true }],
    [[3, 4, 16], { flags: 3, initial: 4, maximum: 16, shared: true }],
  ];
  for (const [stream, expected] of cases) {
    const seenFlags: number[] = [];
    const decoded = decodeWasmLimits(readFrom(stream), (flags) => {
      seenFlags.push(flags);
    });
    expect(decoded).toEqual(expected);
    expect(seenFlags).toEqual([expected.flags]);
  }

  let reads = 0;
  expect(() =>
    decodeWasmLimits(
      () => {
        reads++;
        if (reads === 1) return 4;
        throw new RangeError("must not read initial after invalid flags");
      },
      (flags) => {
        if (flags & 4) throw new TypeError("memory64 rejected first");
      },
    ),
  ).toThrow(new TypeError("memory64 rejected first"));
  expect(reads).toBe(1);
});

test("memory/declarations parseModuleMemory preserves admission and compile error policy", () => {
  expect(parseModuleMemory(buildModule(encodeSection(5, [1, 3, 1, 4])))).toEqual([
    { kind: "shared", origin: "defined", initialPages: pages(1), maximumPages: pages(4) },
  ]);

  let caughtMemory64: unknown;
  try {
    // Truncated immediately after flags=4: memory64 rejection must precede truncation error.
    parseModuleMemory(buildModule(encodeSection(5, [1, 4])));
  } catch (error) {
    caughtMemory64 = error;
  }
  expect(caughtMemory64).toBeInstanceOf(SharedMemoryAdmissionError);
  expect((caughtMemory64 as SharedMemoryAdmissionError).refusal).toEqual({
    kind: "configuration",
    configuration: "memory64-module",
  });

  expect(() => parseModuleMemory(buildModule(encodeSection(5, [1, 8])))).toThrow(
    WebAssembly.CompileError,
  );
  expect(() => parseModuleMemory(buildModule(encodeSection(5, [1, 2, 1])))).toThrow(
    "Shared memory requires maximum",
  );
});

test("link/metadata inspectProfile preserves ExecutableFormatError policy on limits", () => {
  expect(() => inspectProfile(buildCoreWithMemoryLimits([4, 1]), "core.wasm", false)).toThrow(
    ExecutableFormatError,
  );
  expect(() => inspectProfile(buildCoreWithMemoryLimits([3, 1, 4]), "core.wasm", false)).toThrow(
    "shared/memory64 limits are unsupported",
  );

  const validSharedSide = buildRelocatableSide([0, 1], [3, 1, 4]);
  expect(inspectProfile(validSharedSide, "side.wasm", true).memory).toEqual({
    memorySize: 0,
    memoryAlignment: 0,
    tableSize: 0,
    tableAlignment: 0,
  });

  expect(() => inspectProfile(buildRelocatableSide([0, 1], [4, 1]), "side.wasm", true)).toThrow(
    ExecutableFormatError,
  );
  expect(() =>
    inspectProfile(buildRelocatableSide([3, 1, 4], [3, 1, 4]), "side.wasm", true),
  ).toThrow("shared/memory64 limits are unsupported");
});

test("interrupt/rewriter preserves limits policy for shared memory and invalid flags", () => {
  const sharedMemoryImport = buildModule(
    encodeSection(2, encodeVec([encodeImport("env", "memory", [2, 3, 1, 4])])),
  );
  expect(WebAssembly.validate(rewriteInterrupts(sharedMemoryImport))).toBe(true);

  const memory64 = buildModule(encodeSection(5, [1, 4]));
  const sharedTable = buildModule(encodeSection(4, [1, 0x70, 2]));
  const validateSpy = spyOn(WebAssembly, "validate").mockReturnValue(true);
  try {
    // Bypass host WebAssembly.validate so the rewriter's own decodeWasmLimits flag policy runs
    // on engines without memory64/shared-table support, including truncated payloads after flags.
    expect(() => rewriteInterrupts(memory64)).toThrow(
      "unsupported memory64/table64/shared-table limits",
    );
    expect(() => rewriteInterrupts(sharedTable)).toThrow(
      "unsupported memory64/table64/shared-table limits",
    );
  } finally {
    validateSpy.mockRestore();
  }
});

test("interrupt rewrite defaults are shared across rewriter, admitted store and transform id", () => {
  expect(INTERRUPT_INTERVAL).toBe(REWRITER_INTERVAL);
  expect(INTERRUPT_POLICY).toBe(REWRITER_POLICY);
  expect(INTERRUPT_INTERVAL).toBe(4096);
  expect(INTERRUPT_POLICY).toBe("countdown");

  const transformId = interruptTransformId();
  expect(transformId).toContain(
    `interrupt-r${INTERRUPT_REWRITER_REVISION}-${INTERRUPT_POLICY}-${INTERRUPT_INTERVAL}-`,
  );

  const source = buildLoopModule();
  const implicitDefault = rewriteInterrupts(source);
  const explicitDefault = rewriteInterrupts(source, {
    interval: INTERRUPT_INTERVAL,
    policy: INTERRUPT_POLICY,
  });
  expect(implicitDefault).toEqual(explicitDefault);

  const fastCountdown = rewriteInterrupts(source, { interval: 2, policy: "countdown" });
  const entryPolicy = rewriteInterrupts(source, { interval: 2, policy: "entry" });
  expect(fastCountdown).not.toEqual(implicitDefault);
  expect(entryPolicy).not.toEqual(fastCountdown);

  const runSpin = (bytes: Uint8Array<ArrayBuffer>, iterations: number): number => {
    let checks = 0;
    const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
      runtime_proc: {
        __waffle_fatal: () => {
          checks++;
          return 0;
        },
      },
    });
    (instance.exports.spin as (count: number) => void)(iterations);
    return checks;
  };

  // Default countdown=4096: 1 entry + 3 loop ticks = 4 < 4096 -> 0 host calls.
  expect(runSpin(implicitDefault, 3)).toBe(0);
  // interval=2 countdown: 1 entry + 3 loop ticks = 4 ticks -> 2 host calls.
  expect(runSpin(fastCountdown, 3)).toBe(2);
  // policy="entry", interval=2: 1 immediate entry check + 3 loop ticks (1 countdown hit) -> 2 calls;
  // with 1 iteration, entry checks immediately (1 call) while countdown=2 has 1+1=2 ticks (1 call);
  // with 2 iterations, entry has 1 (entry) + 1 (2 loop ticks) = 2 calls while countdown=2 has 3 ticks = 1 call.
  expect(runSpin(fastCountdown, 2)).toBe(1);
  expect(runSpin(entryPolicy, 2)).toBe(2);
});
