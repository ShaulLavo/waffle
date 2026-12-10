import {
  RUNTIME_PROC_SIGNATURES,
  wasmSignatureMatches,
  type WasmFunctionSignature,
} from "../core/preview1-abi.ts";
import {
  WASM_BLOCK_VOID,
  WASM_F32_BYTES,
  WASM_F64_BYTES,
  WASM_FUNC_TYPE,
  WASM_MEMORY_NAME,
  WASM_V128_BYTES,
  WASM_WAIT32_ALIGN_LOG2,
  WASM_WAIT64_ALIGN_LOG2,
  WasmAtomic,
  WasmCatch,
  WasmCustomSection,
  WasmDataSegment,
  WasmElemSegment,
  WasmImportKind,
  WasmImportModule,
  WasmMisc,
  WasmMutability,
  WasmOp,
  WasmSection,
  WasmSignedType,
  WasmSimd,
  WasmValType,
  WasmWaitImport,
} from "../memory/wasm-format.ts";
import { decodeWasmLimits } from "../memory/limits.ts";
import { InterruptProfile, type InterruptRewriteProfile } from "../core/interrupt-profile.ts";

// Bump on every edit. interrupt-transform-pin.test.ts binds this revision to the implementation.
export const INTERRUPT_REWRITER_REVISION = 32;

/**
 * Fail-closed core-Wasm interrupt instrumentation. Supported features are MVP,
 * SIMD, multi-value, sign extension, saturating conversions, bulk memory,
 * untyped reference tables, standard exceptions, tail calls, and non-waiting threads instructions.
 *
 * Every defined-function entry and loop header consumes one module-wide tick.
 * The host is called only when the countdown reaches zero. Resetting BEFORE the
 * call makes synchronous reentry safe. A nonzero host result traps in Wasm;
 * interrupt delivery must not depend on Worker.terminate() stopping a host call.
 *
 * All custom sections are discarded: their names/offsets can become stale.
 * Relocation/linking/dynamic-linking metadata is instead refused, not silently
 * turned from an object/shared library into an executable module.
 */
export type { InterruptRewriteProfile };
/** When the injected host check runs: on a countdown of backward branches, or on function entry. */
const CheckpointPolicy = { COUNTDOWN: "countdown", ENTRY: "entry" } as const;
type InterruptCheckpointPolicy = (typeof CheckpointPolicy)[keyof typeof CheckpointPolicy];

export const INTERRUPT_INTERVAL = 4096;
export const INTERRUPT_POLICY = CheckpointPolicy.COUNTDOWN;

export interface InterruptRewriteOptions {
  /** Only supervised threads replace native Wasm waits with tracked host waits. */
  profile?: InterruptRewriteProfile;
  /** Positive i32 countdown; production uses 4096. */
  interval?: number;
  /** Benchmark baseline: always check at entries, countdown at loop headers. */
  policy?: InterruptCheckpointPolicy;
}

const encoder = new TextEncoder();
// Wasm names are length-delimited: a leading U+FEFF is content, not a BOM.
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const HEADER = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
const SECTION_ORDER: readonly number[] = [
  WasmSection.Type,
  WasmSection.Import,
  WasmSection.Function,
  WasmSection.Table,
  WasmSection.Memory,
  WasmSection.Tag,
  WasmSection.Global,
  WasmSection.Export,
  WasmSection.Start,
  WasmSection.Element,
  WasmSection.DataCount,
  WasmSection.Code,
  WasmSection.Data,
];
/** Memory limits flags of a shared memory with a maximum. */
const SHARED_LIMITS_FLAGS = 3;
const TAG_ATTRIBUTE_EXCEPTION = 0;
/** Parameters of the host wait imports; the wrapper stores the result in the next local. */
const WAIT_PARAMETERS = 4;
const CONSTANT_EXPRESSION_OPCODES: ReadonlySet<number> = new Set([
  WasmOp.End,
  WasmOp.GlobalGet,
  WasmOp.I32Const,
  WasmOp.I64Const,
  WasmOp.F32Const,
  WasmOp.F64Const,
  WasmOp.RefNull,
  WasmOp.RefFunc,
  WasmOp.PrefixSimd,
]);
const BLOCK_TYPES: ReadonlySet<number> = new Set(Object.values(WasmSignedType));
const REFERENCE_HEAP_TYPES: ReadonlySet<number> = new Set([
  WasmSignedType.FuncRef,
  WasmSignedType.ExternRef,
  WasmSignedType.ExnRef,
]);
const FATAL_IMPORT_NAME = "__waffle_fatal";

type FunctionSignature = WasmFunctionSignature;

function fail(reason: string): never {
  throw new WebAssembly.CompileError(`Cannot instrument WebAssembly: ${reason}`);
}

class Reader {
  position = 0;
  readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }
  byte(): number {
    const value = this.bytes[this.position++];
    if (value === undefined) fail("truncated binary");
    return value;
  }
  u32(): number {
    let result = 0;
    let multiplier = 1;
    for (let i = 0; i < 5; i++) {
      const byte = this.byte();
      if (i === 4 && byte > 15) fail("u32 LEB overflow");
      result += (byte & 127) * multiplier;
      if (!(byte & 128)) return result;
      multiplier *= 128;
    }
    return fail("u32 LEB overflow");
  }
  signed(maxBytes: number): number {
    let result = 0;
    let multiplier = 1;
    for (let i = 0; i < maxBytes; i++) {
      const byte = this.byte();
      result += (byte & 127) * multiplier;
      multiplier *= 128;
      if (!(byte & 128)) return byte & 64 ? result - multiplier : result;
    }
    return fail("signed LEB overflow");
  }
  take(length: number): Uint8Array {
    if (length > this.bytes.length - this.position) fail("truncated binary");
    const result = this.bytes.subarray(this.position, this.position + length);
    this.position += length;
    return result;
  }
  name(): string {
    const bytes = this.take(this.u32());
    try {
      return decoder.decode(bytes);
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      return fail("invalid UTF-8 name");
    }
  }
  done(): void {
    if (this.position !== this.bytes.length) fail("unconsumed section or function body");
  }
}

/** Grow geometrically, and copy whole unchanged instruction spans, not opcodes. */
class Writer {
  private buffer: Uint8Array;
  private length = 0;
  constructor(capacity = 128) {
    this.buffer = new Uint8Array(capacity);
  }
  bytes(bytes: Uint8Array): void {
    const required = this.length + bytes.length;
    if (required > this.buffer.length) {
      const buffer = new Uint8Array(Math.max(required, this.buffer.length * 2));
      buffer.set(this.buffer.subarray(0, this.length));
      this.buffer = buffer;
    }
    this.buffer.set(bytes, this.length);
    this.length = required;
  }
  byte(byte: number): void {
    if (this.length === this.buffer.length) {
      const buffer = new Uint8Array(Math.max(16, this.length * 2));
      buffer.set(this.buffer);
      this.buffer = buffer;
    }
    this.buffer[this.length++] = byte;
  }
  u32(value: number): void {
    do {
      const byte = value % 128;
      value = Math.floor(value / 128);
      this.byte(byte | (value ? 128 : 0));
    } while (value);
  }
  i32(value: number): void {
    for (;;) {
      const byte = value & 127;
      value >>= 7;
      const done = (value === 0 && !(byte & 64)) || (value === -1 && !!(byte & 64));
      this.byte(byte | (done ? 0 : 128));
      if (done) return;
    }
  }
  name(value: string): void {
    const bytes = encoder.encode(value);
    this.u32(bytes.length);
    this.bytes(bytes);
  }
  finish(): Uint8Array<ArrayBuffer> {
    return this.buffer.slice(0, this.length);
  }
}

function valueType(reader: Reader): number {
  switch (reader.byte()) {
    case WasmValType.I32:
    case WasmValType.I64:
    case WasmValType.F32:
    case WasmValType.F64: // numeric
    case WasmValType.V128:
    case WasmValType.ExnRef:
    case WasmValType.FuncRef:
    case WasmValType.ExternRef: // untyped funcref/externref
      return reader.bytes[reader.position - 1]!;
    default:
      fail("unsupported value type (GC or typed reference)");
  }
}

interface ImportSummary {
  readonly importedFunctions: number;
  readonly memories: number;
  readonly sharedEnvMemories: number;
  readonly globals: number;
  readonly tags: number;
}
function readSharedEnvMemory(reader: Reader, namespace: string, name: string): number {
  const flags = limits(reader, true);
  return namespace === "env" && name === WASM_MEMORY_NAME && flags === SHARED_LIMITS_FLAGS ? 1 : 0;
}
function validateImports(
  reader: Reader,
  count: number,
  functionTypes: readonly FunctionSignature[],
): ImportSummary {
  let importedFunctions = 0;
  let memories = 0;
  let sharedEnvMemories = 0;
  let globals = 0;
  let tags = 0;
  for (let i = 0; i < count; i++) {
    const namespace = reader.name();
    const name = reader.name();
    const kind = reader.byte();
    if (namespace === WasmImportModule.RuntimeProc) {
      if (kind !== WasmImportKind.Function) fail(`runtime_proc.${name} must be a function import`);
      const typeIndex = reader.u32();
      const expected = RUNTIME_PROC_SIGNATURES.get(name);
      if (name === FATAL_IMPORT_NAME || !expected) fail(`unsupported runtime_proc import ${name}`);
      if (!wasmSignatureMatches(functionTypes[typeIndex], expected))
        fail(`invalid runtime_proc.${name} signature`);
      importedFunctions++;
      continue;
    }
    switch (kind) {
      case WasmImportKind.Function:
        reader.u32();
        importedFunctions++;
        break;
      case WasmImportKind.Table:
        referenceType(reader);
        limits(reader, false);
        break;
      case WasmImportKind.Memory:
        sharedEnvMemories += readSharedEnvMemory(reader, namespace, name);
        memories++;
        break;
      case WasmImportKind.Global:
        valueType(reader);
        if (reader.byte() > WasmMutability.Var) fail("unsupported global mutability");
        globals++;
        break;
      case WasmImportKind.Tag:
        tagType(reader, functionTypes);
        tags++;
        break;
      default:
        fail("unsupported import kind");
    }
  }
  return { importedFunctions, memories, sharedEnvMemories, globals, tags };
}
function tagType(reader: Reader, functionTypes: readonly FunctionSignature[]): void {
  if (reader.byte() !== TAG_ATTRIBUTE_EXCEPTION) fail("unsupported tag attribute");
  const signature = functionTypes[reader.u32()];
  if (!signature || signature.results.length !== 0) fail("invalid tag function type");
}

function tagSection(reader: Reader, functionTypes: readonly FunctionSignature[]): number {
  const count = reader.u32();
  for (let index = 0; index < count; index++) tagType(reader, functionTypes);
  reader.done();
  return count;
}

function tagIndex(reader: Reader, tags: number): void {
  if (reader.u32() >= tags) fail("invalid tag index");
}

function catchTable(reader: Reader, tags: number, depth: number): void {
  const count = reader.u32();
  for (let index = 0; index < count; index++) {
    const kind = reader.byte();
    if (kind > WasmCatch.CatchAllRef) fail("unsupported try_table catch kind");
    if (kind <= WasmCatch.CatchRef) tagIndex(reader, tags);
    // Catch labels exclude the try_table body, but include the function label.
    if (reader.u32() > depth) fail("invalid try_table catch target");
  }
}

function referenceType(reader: Reader): void {
  const type = reader.byte();
  if (type !== WasmValType.FuncRef && type !== WasmValType.ExternRef && type !== WasmValType.ExnRef)
    fail("unsupported typed reference or GC heap type");
}
function blockType(reader: Reader): void {
  const type = reader.signed(5);
  if (type >= 0 || BLOCK_TYPES.has(type)) return;
  fail("unsupported block type (GC or typed reference)");
}
function limits(reader: Reader, memory: boolean): number {
  // Threads are supported only for memories. No memory64, table64, custom
  // pages, shared-everything tables, or future limits flags.
  return decodeWasmLimits(
    () => reader.u32(),
    (flags) => {
      if (flags > (memory ? 3 : 1)) fail("unsupported memory64/table64/shared-table limits");
    },
  ).flags;
}
function memoryIndex(reader: Reader): void {
  if (reader.u32() !== 0) fail("multi-memory is unsupported");
}
function memoryArgument(reader: Reader): void {
  if (reader.u32() >= 64) fail("multi-memory or unknown memory argument flags");
  reader.u32();
}

// Standard SIMD encodings from WebAssembly's BinarySIMD table. Reserved holes stay
// rejected instead of being treated as a broad 0xfd opcode range.
const SIMD_MEMORY_OPCODES = new Set([
  0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x54, 0x55, 0x56, 0x57,
  0x58, 0x59, 0x5a, 0x5b, 0x5c, 0x5d,
]);
const SIMD_LANE_OPCODES = new Set([
  0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x21, 0x22,
]);
const SIMD_NO_IMMEDIATE_RANGES = [
  [0x0e, 0x14],
  [0x23, 0x52],
  [0x53, 0x53],
  [0x5e, 0x5f],
  [0x60, 0x7d],
  [0x7e, 0x7f],
  [0x80, 0x93],
  [0x94, 0x99],
  [0x9b, 0x9f],
  [0xa0, 0xa1],
  [0xa3, 0xa4],
  [0xa7, 0xaa],
  [0xab, 0xae],
  [0xb1, 0xb1],
  [0xb5, 0xba],
  [0xbc, 0xbf],
  [0xc0, 0xc1],
  [0xc3, 0xc4],
  [0xc7, 0xca],
  [0xcb, 0xce],
  [0xd1, 0xd1],
  [0xd5, 0xdf],
  [0xe0, 0xe1],
  [0xe3, 0xeb],
  [0xec, 0xed],
  [0xef, 0xff],
] as const;

function inRanges(value: number, ranges: readonly (readonly [number, number])[]): boolean {
  return ranges.some(([start, end]) => value >= start && value <= end);
}
function simdInstruction(reader: Reader, constant: boolean): void {
  const opcode = reader.u32();
  if (constant && opcode !== WasmSimd.V128Const)
    fail("unsupported constant-expression instruction");
  if (SIMD_MEMORY_OPCODES.has(opcode)) {
    memoryArgument(reader);
    if (opcode >= WasmSimd.LoadLaneFirst && opcode <= WasmSimd.LoadLaneLast) reader.byte();
    return;
  }
  if (opcode === WasmSimd.V128Const || opcode === WasmSimd.Shuffle) {
    reader.take(WASM_V128_BYTES);
    return;
  }
  if (SIMD_LANE_OPCODES.has(opcode)) {
    reader.byte();
    return;
  }
  if (inRanges(opcode, SIMD_NO_IMMEDIATE_RANGES)) return;
  fail(`unsupported SIMD opcode 0xfd:${opcode}`);
}

interface InstructionContext {
  importedFunctions: number;
  tags: number;
  checkpoint: Uint8Array;
  addedImports: number;
  waits: { wait32: number; wait64: number } | null;
}
function shifted(
  index: number,
  context: Pick<InstructionContext, "importedFunctions" | "addedImports">,
): number {
  return index < context.importedFunctions ? index : index + context.addedImports;
}

function miscInstruction(reader: Reader): void {
  const sub = reader.u32();
  switch (sub) {
    case WasmMisc.MemoryInit:
      reader.u32();
      memoryIndex(reader);
      break; // memory.init
    case WasmMisc.DataDrop:
    case WasmMisc.ElemDrop:
      reader.u32();
      break; // data.drop, elem.drop
    case WasmMisc.MemoryCopy:
      memoryIndex(reader);
      memoryIndex(reader);
      break;
    case WasmMisc.MemoryFill:
      memoryIndex(reader);
      break;
    case WasmMisc.TableInit:
    case WasmMisc.TableCopy:
      reader.u32();
      reader.u32();
      break; // table.init/copy
    case WasmMisc.TableGrow:
    case WasmMisc.TableSize:
    case WasmMisc.TableFill:
      reader.u32();
      break; // table.grow/size/fill
    default:
      // trunc_sat occupies 0..TruncSatLast and carries no immediate.
      if (sub > WasmMisc.TruncSatLast) fail(`unsupported bulk/numeric opcode 0xfc:${sub}`);
  }
}

/** Parse one complete expression. Validation has already checked its typing. */
function instructions(
  reader: Reader,
  writer: Writer,
  context: InstructionContext,
  constant: boolean,
): void {
  let depth = 0;
  let copiedFrom = reader.position;
  const flush = (end: number) => writer.bytes(reader.bytes.subarray(copiedFrom, end));
  for (;;) {
    const start = reader.position;
    const opcode = reader.byte();
    if (constant && !CONSTANT_EXPRESSION_OPCODES.has(opcode)) {
      fail("unsupported constant-expression instruction");
    }
    switch (opcode) {
      case WasmOp.TryTable:
        blockType(reader);
        catchTable(reader, context.tags, depth);
        depth++;
        break;
      case WasmOp.Throw:
        tagIndex(reader, context.tags);
        break;
      case WasmOp.ThrowRef: // throw_ref has no immediate
        break;
      case WasmOp.Block:
      case WasmOp.Loop:
      case WasmOp.If:
        blockType(reader);
        depth++;
        if (opcode === WasmOp.Loop) {
          flush(reader.position);
          writer.bytes(context.checkpoint);
          copiedFrom = reader.position;
        }
        break;
      case WasmOp.End:
        if (depth === 0) {
          flush(reader.position);
          return;
        }
        depth--;
        break;
      case WasmOp.Br:
      case WasmOp.BrIf: // branches
      case WasmOp.LocalGet:
      case WasmOp.LocalSet:
      case WasmOp.LocalTee: // locals
      case WasmOp.GlobalGet:
      case WasmOp.GlobalSet: // globals
      case WasmOp.TableGet:
      case WasmOp.TableSet: // tables
        reader.u32();
        break;
      case WasmOp.BrTable: {
        const count = reader.u32();
        for (let i = 0; i <= count; i++) reader.u32();
        break;
      }
      case WasmOp.Call:
      case WasmOp.ReturnCall:
      case WasmOp.RefFunc: {
        // call, return_call, ref.func
        const index = reader.u32();
        flush(start);
        writer.byte(opcode);
        writer.u32(shifted(index, context));
        copiedFrom = reader.position;
        break;
      }
      case WasmOp.CallIndirect:
      case WasmOp.ReturnCallIndirect: // indirect calls: type index, table index
        reader.u32();
        reader.u32();
        break;
      case WasmOp.SelectTyped: {
        const count = reader.u32();
        for (let i = 0; i < count; i++) valueType(reader);
        break;
      }
      case WasmOp.MemorySize:
      case WasmOp.MemoryGrow:
        memoryIndex(reader);
        break;
      case WasmOp.I32Const:
        reader.signed(5);
        break;
      case WasmOp.I64Const:
        reader.signed(10);
        break; // value unused; no lossy re-encoding
      case WasmOp.F32Const:
        reader.take(WASM_F32_BYTES);
        break;
      case WasmOp.F64Const:
        reader.take(WASM_F64_BYTES);
        break;
      case WasmOp.PrefixSimd:
        simdInstruction(reader, constant);
        break;
      case WasmOp.RefNull: {
        // Unlike a table's reftype byte, ref.null carries signed LEB33.
        // Accept its legal padded encodings, but never concrete/GC heap types.
        const heapType = reader.signed(5);
        if (!REFERENCE_HEAP_TYPES.has(heapType))
          fail("unsupported typed reference or GC heap type");
        break;
      }
      case WasmOp.PrefixMisc:
        miscInstruction(reader);
        break;
      case WasmOp.PrefixAtomic:
        copiedFrom = atomicInstruction(reader, writer, context, start, copiedFrom);
        break;
      // Exact no-immediate core instructions. Numeric 0x45..0xc4 is the
      // contiguous MVP + sign-extension range; no proposal prefixes live here.
      case WasmOp.Unreachable:
      case WasmOp.Nop:
      case WasmOp.Else:
      case WasmOp.Return:
      case WasmOp.Drop:
      case WasmOp.Select:
      case WasmOp.RefIsNull:
        break;
      default:
        if (opcode >= WasmOp.LoadFirst && opcode <= WasmOp.StoreLast) memoryArgument(reader);
        else if (opcode < WasmOp.NumericFirst || opcode > WasmOp.NumericLast) {
          fail(
            `unsupported opcode 0x${opcode.toString(16)} (GC/legacy EH/typed calls or unknown proposal)`,
          );
        }
    }
  }
}

function atomicInstruction(
  reader: Reader,
  writer: Writer,
  context: InstructionContext,
  start: number,
  copiedFrom: number,
): number {
  const sub = reader.u32();
  if (sub === WasmAtomic.Wait32 || sub === WasmAtomic.Wait64) {
    if (!context.waits) fail("atomic.wait is unbounded and unsupported");
    if (
      reader.u32() !== (sub === WasmAtomic.Wait32 ? WASM_WAIT32_ALIGN_LOG2 : WASM_WAIT64_ALIGN_LOG2)
    )
      fail("invalid atomic.wait alignment");
    const offset = reader.u32();
    writer.bytes(reader.bytes.subarray(copiedFrom, start));
    writer.byte(WasmOp.I32Const);
    writer.i32(offset | 0);
    writer.byte(WasmOp.Call);
    writer.u32(sub === WasmAtomic.Wait32 ? context.waits.wait32 : context.waits.wait64);
    return reader.position;
  }
  if (sub === WasmAtomic.Fence) {
    if (reader.byte() !== 0) fail("unknown atomic.fence flags");
  } else if (
    sub === WasmAtomic.Notify ||
    (sub >= WasmAtomic.LoadFirst && sub <= WasmAtomic.RmwLast)
  ) {
    memoryArgument(reader);
  } else fail(`unsupported atomic opcode 0xfe:${sub}`);
  return copiedFrom;
}

function checkpoint(global: number, hostFunction: number, interval: number): Uint8Array {
  const writer = new Writer();
  writer.byte(WasmOp.GlobalGet);
  writer.u32(global); // global.get counter
  writer.byte(WasmOp.I32Const);
  writer.i32(1);
  writer.byte(WasmOp.I32Sub);
  writer.byte(WasmOp.GlobalSet);
  writer.u32(global);
  writer.byte(WasmOp.GlobalGet);
  writer.u32(global);
  writer.byte(WasmOp.I32Eqz);
  writer.byte(WasmOp.If);
  writer.byte(WASM_BLOCK_VOID); // if void
  writer.byte(WasmOp.I32Const);
  writer.i32(interval);
  writer.byte(WasmOp.GlobalSet);
  writer.u32(global); // reset before reentrant host call
  writer.bytes(hostCheck(hostFunction));
  writer.byte(WasmOp.End);
  return writer.finish();
}
function hostCheck(hostFunction: number): Uint8Array {
  const writer = new Writer();
  writer.byte(WasmOp.Call);
  writer.u32(hostFunction);
  writer.byte(WasmOp.If);
  writer.byte(WASM_BLOCK_VOID); // if returned signal != 0
  writer.byte(WasmOp.Unreachable);
  writer.byte(WasmOp.End);
  return writer.finish();
}

function appendFunctionImport(writer: Writer, name: string, type: number): void {
  writer.name(WasmImportModule.RuntimeProc);
  writer.name(name);
  writer.byte(WasmImportKind.Function);
  writer.u32(type);
}

function appendWaitWrapper(code: Writer, hostFunction: number): void {
  const writer = new Writer();
  writer.bytes(new Uint8Array([1, 1, WasmValType.I32])); // one i32 result local
  for (let index = 0; index < WAIT_PARAMETERS; index++) {
    writer.byte(WasmOp.LocalGet);
    writer.u32(index);
  }
  writer.byte(WasmOp.Call);
  writer.u32(hostFunction);
  writer.bytes(
    new Uint8Array([
      WasmOp.LocalTee,
      WAIT_PARAMETERS,
      WasmOp.I32Const,
      0,
      WasmOp.I32LtS, // local.tee result; i32.const 0; i32.lt_s
      WasmOp.If,
      WASM_BLOCK_VOID,
      WasmOp.Unreachable,
      WasmOp.End, // if void; unreachable; end
      WasmOp.LocalGet,
      WAIT_PARAMETERS,
      WasmOp.End,
    ]),
  );
  const body = writer.finish();
  code.u32(body.length);
  code.bytes(body);
}

function rewriteSettings(options: InterruptRewriteOptions) {
  const profile = options.profile ?? InterruptProfile.Ordinary;
  if (profile !== InterruptProfile.Ordinary && profile !== InterruptProfile.Supervised)
    fail("unknown rewrite profile");
  const supervised = profile === InterruptProfile.Supervised;
  const addedImports = supervised ? 3 : 1;
  const interval = options.interval ?? INTERRUPT_INTERVAL;
  const policy = options.policy ?? INTERRUPT_POLICY;
  if (!Number.isInteger(interval) || interval < 1 || interval > 0x7fffffff)
    fail("interval must be a positive i32");
  if (policy !== CheckpointPolicy.COUNTDOWN && policy !== CheckpointPolicy.ENTRY)
    fail("unknown checkpoint policy");
  return { interval, policy, supervised, addedImports };
}

function valueTypes(reader: Reader): number[] {
  const count = reader.u32();
  const values: number[] = [];
  for (let index = 0; index < count; index++) values.push(valueType(reader));
  return values;
}

function appendStartWrapper(code: Writer, fatalImport: number, targetImport: number): void {
  const writer = new Writer();
  writer.byte(0); // 0 locals
  writer.bytes(hostCheck(fatalImport));
  writer.byte(WasmOp.Call);
  writer.u32(targetImport);
  writer.byte(WasmOp.End);
  const body = writer.finish();
  code.u32(body.length);
  code.bytes(body);
}

function readOriginalStart(sections: Sections): number | undefined {
  const start = sections.get(WasmSection.Start);
  if (!start) return undefined;
  const reader = new Reader(start);
  const index = reader.u32();
  reader.done();
  return index;
}

function rewriteTypeSection(reader: Reader, supervised: boolean, needVoidType: boolean) {
  const count = reader.u32();
  const start = reader.position;
  const functionTypes: FunctionSignature[] = [];
  for (let index = 0; index < count; index++) {
    if (reader.byte() !== WASM_FUNC_TYPE) fail("unsupported GC recursive/subtype definition");
    functionTypes.push({ params: valueTypes(reader), results: valueTypes(reader) });
  }
  reader.done();
  const extra = (supervised ? 3 : 1) + (needVoidType ? 1 : 0);
  const writer = new Writer();
  writer.u32(count + extra);
  writer.bytes(reader.bytes.subarray(start));
  writer.bytes(new Uint8Array([WASM_FUNC_TYPE, 0, 1, WasmValType.I32]));
  if (supervised) {
    const { I32, I64 } = WasmValType;
    writer.bytes(new Uint8Array([WASM_FUNC_TYPE, 4, I32, I32, I64, I32, 1, I32]));
    writer.bytes(new Uint8Array([WASM_FUNC_TYPE, 4, I32, I64, I64, I32, 1, I32]));
  }
  const voidTypeIndex = count + (supervised ? 3 : 1);
  if (needVoidType) writer.bytes(new Uint8Array([WASM_FUNC_TYPE, 0, 0]));
  return { bytes: writer.finish(), functionTypes, voidTypeIndex };
}

function rewriteImportSection(
  reader: Reader,
  functionTypes: readonly FunctionSignature[],
  supervised: boolean,
) {
  const count = reader.u32();
  const start = reader.position;
  const summary = validateImports(reader, count, functionTypes);
  reader.done();
  const writer = new Writer();
  writer.u32(count + (supervised ? 3 : 1));
  writer.bytes(reader.bytes.subarray(start));
  appendFunctionImport(writer, FATAL_IMPORT_NAME, functionTypes.length);
  if (supervised) {
    appendFunctionImport(writer, WasmWaitImport.Wait32, functionTypes.length + 1);
    appendFunctionImport(writer, WasmWaitImport.Wait64, functionTypes.length + 2);
  }
  return { ...summary, bytes: writer.finish() };
}

type Sections = Map<number, Uint8Array>;

function checkCustomSection(data: Uint8Array): void {
  const name = new Reader(data).name();
  if (
    name === WasmCustomSection.Linking ||
    name === WasmCustomSection.Dylink ||
    name.startsWith("dylink.") ||
    name.startsWith("reloc.")
  ) {
    fail(`linker metadata ${name} is unsupported`);
  }
}

function readSections(bytes: Uint8Array): Sections {
  const reader = new Reader(bytes);
  const header = reader.take(8);
  if (!header.every((byte, i) => byte === HEADER[i])) fail("not a core Wasm version 1 module");
  const sections = new Map<number, Uint8Array>();
  let previousSection = -1;
  while (reader.position < bytes.length) {
    const id = reader.byte();
    const data = reader.take(reader.u32());
    if (id === WasmSection.Custom) {
      checkCustomSection(data);
      continue;
    }
    const order = SECTION_ORDER.indexOf(id);
    if (order < 0 || sections.has(id)) fail(`unsupported or duplicate section ${id}`);
    if (order <= previousSection) fail(`out-of-order section ${id}`);
    previousSection = order;
    sections.set(id, data);
  }
  return sections;
}

function sectionReader(sections: Sections, id: number): Reader {
  return new Reader(sections.get(id) ?? new Uint8Array([0]));
}

function rewriteFunctionSection(
  sections: Sections,
  supervised: boolean,
  typeCount: number,
  startWrapperType?: number,
): number {
  const functionReader = sectionReader(sections, WasmSection.Function);
  const functionCount = functionReader.u32();
  const functionStart = functionReader.position;
  for (let i = 0; i < functionCount; i++) functionReader.u32();
  functionReader.done();
  const added = (supervised ? 2 : 0) + (startWrapperType === undefined ? 0 : 1);
  if (added > 0) {
    const writer = new Writer();
    writer.u32(functionCount + added);
    writer.bytes(functionReader.bytes.subarray(functionStart));
    if (supervised) {
      writer.u32(typeCount + 1);
      writer.u32(typeCount + 2);
    }
    if (startWrapperType !== undefined) writer.u32(startWrapperType);
    sections.set(WasmSection.Function, writer.finish());
  }
  return functionCount;
}

function validateTables(tableReader: Reader): void {
  const tables = tableReader.u32();
  for (let i = 0; i < tables; i++) {
    referenceType(tableReader);
    limits(tableReader, false);
  }
  tableReader.done();
}

function validateMemories(
  memoryReader: Reader,
  imports: ReturnType<typeof validateImports>,
  supervised: boolean,
): void {
  const memoryCount = memoryReader.u32();
  if (imports.memories + memoryCount > 1) fail("multi-memory is unsupported");
  for (let i = 0; i < memoryCount; i++) limits(memoryReader, true);
  memoryReader.done();
  if (supervised && (imports.sharedEnvMemories !== 1 || memoryCount !== 0))
    fail("supervised threads require one imported shared env.memory with a maximum");
}

function rewriteGlobalSection(
  globalReader: Reader,
  definedGlobals: number,
  context: InstructionContext,
  interval: number,
): Uint8Array {
  const globalWriter = new Writer();
  globalWriter.u32(definedGlobals + 1);
  for (let i = 0; i < definedGlobals; i++) {
    const start = globalReader.position;
    valueType(globalReader);
    if (globalReader.byte() > WasmMutability.Var) fail("unsupported global mutability");
    globalWriter.bytes(globalReader.bytes.subarray(start, globalReader.position));
    instructions(globalReader, globalWriter, context, true);
  }
  globalReader.done();
  globalWriter.byte(WasmValType.I32);
  globalWriter.byte(WasmMutability.Var); // private mutable i32
  globalWriter.byte(WasmOp.I32Const);
  globalWriter.i32(interval);
  globalWriter.byte(WasmOp.End);
  return globalWriter.finish();
}

function rewriteExportSection(sections: Sections, context: InstructionContext): void {
  const exportReader = sectionReader(sections, WasmSection.Export);
  const exportWriter = new Writer();
  const exportCount = exportReader.u32();
  exportWriter.u32(exportCount);
  for (let i = 0; i < exportCount; i++) {
    const start = exportReader.position;
    exportReader.name();
    const kind = exportReader.byte();
    if (kind > WasmImportKind.Tag) fail("unsupported export kind");
    exportWriter.bytes(exportReader.bytes.subarray(start, exportReader.position));
    const index = exportReader.u32();
    if (kind === WasmImportKind.Tag && index >= context.tags) fail("invalid exported tag index");
    exportWriter.u32(kind === WasmImportKind.Function ? shifted(index, context) : index);
  }
  exportReader.done();
  if (sections.has(WasmSection.Export)) sections.set(WasmSection.Export, exportWriter.finish());
}

function rewriteStartSection(
  sections: Sections,
  context: InstructionContext,
  startWrapperIndex?: number,
): void {
  const start = sections.get(WasmSection.Start);
  if (!start) return;
  const reader = new Reader(start);
  const target = reader.u32();
  reader.done();
  const writer = new Writer();
  writer.u32(startWrapperIndex ?? shifted(target, context));
  sections.set(WasmSection.Start, writer.finish());
}

function rewriteElementSegment(
  elementReader: Reader,
  elementWriter: Writer,
  context: InstructionContext,
): void {
  const flags = elementReader.u32();
  if (flags > WasmElemSegment.DeclarativeExprs) fail("unsupported element segment flags");
  elementWriter.u32(flags);
  if (flags === WasmElemSegment.ActiveTableFuncs || flags === WasmElemSegment.ActiveTableExprs)
    elementWriter.u32(elementReader.u32());
  if (
    flags === WasmElemSegment.ActiveFuncs ||
    flags === WasmElemSegment.ActiveTableFuncs ||
    flags === WasmElemSegment.ActiveExprs ||
    flags === WasmElemSegment.ActiveTableExprs
  )
    instructions(elementReader, elementWriter, context, true);
  if (
    flags === WasmElemSegment.PassiveFuncs ||
    flags === WasmElemSegment.ActiveTableFuncs ||
    flags === WasmElemSegment.DeclarativeFuncs
  ) {
    if (elementReader.byte() !== 0) fail("unsupported element kind");
    elementWriter.byte(0);
  }
  if (flags >= WasmElemSegment.PassiveExprs) {
    const start = elementReader.position;
    referenceType(elementReader);
    elementWriter.bytes(elementReader.bytes.subarray(start, elementReader.position));
  }
  const count = elementReader.u32();
  elementWriter.u32(count);
  for (let j = 0; j < count; j++) {
    if (flags < WasmElemSegment.ActiveExprs)
      elementWriter.u32(shifted(elementReader.u32(), context));
    else instructions(elementReader, elementWriter, context, true);
  }
}

function rewriteElementSection(sections: Sections, context: InstructionContext): void {
  const elementReader = sectionReader(sections, WasmSection.Element);
  const elementWriter = new Writer();
  const elementCount = elementReader.u32();
  elementWriter.u32(elementCount);
  for (let i = 0; i < elementCount; i++) {
    rewriteElementSegment(elementReader, elementWriter, context);
  }
  elementReader.done();
  if (sections.has(WasmSection.Element)) sections.set(WasmSection.Element, elementWriter.finish());
}

function rewriteCodeSection(
  sections: Sections,
  context: InstructionContext,
  functionCount: number,
  settings: ReturnType<typeof rewriteSettings>,
  definedStartBodyIndex: number | undefined,
  importedStartIndex: number | undefined,
): void {
  const { policy, supervised } = settings;
  const { importedFunctions } = context;
  const codeReader = sectionReader(sections, WasmSection.Code);
  const codeWriter = new Writer(sections.get(WasmSection.Code)?.length);
  const bodies = codeReader.u32();
  if (bodies !== functionCount) fail("function/code count mismatch");
  const addedBodies = (supervised ? 2 : 0) + (importedStartIndex === undefined ? 0 : 1);
  codeWriter.u32(bodies + addedBodies);
  const entry =
    policy === CheckpointPolicy.ENTRY ? hostCheck(importedFunctions) : context.checkpoint;
  const startGate = hostCheck(importedFunctions);
  for (let i = 0; i < bodies; i++) {
    const body = new Reader(codeReader.take(codeReader.u32()));
    const writer = new Writer(body.bytes.length + entry.length + startGate.length + 32);
    const locals = body.u32();
    for (let j = 0; j < locals; j++) {
      body.u32();
      valueType(body);
    }
    writer.bytes(body.bytes.subarray(0, body.position));
    if (i === definedStartBodyIndex) writer.bytes(startGate);
    writer.bytes(entry);
    instructions(body, writer, context, false);
    body.done();
    const result = writer.finish();
    codeWriter.u32(result.length);
    codeWriter.bytes(result);
  }
  codeReader.done();
  if (supervised) {
    appendWaitWrapper(codeWriter, importedFunctions + 1);
    appendWaitWrapper(codeWriter, importedFunctions + 2);
  }
  if (importedStartIndex !== undefined) {
    appendStartWrapper(codeWriter, importedFunctions, importedStartIndex);
  }
  if (sections.has(WasmSection.Code) || addedBodies > 0)
    sections.set(WasmSection.Code, codeWriter.finish());
}

function rewriteDataSection(sections: Sections, context: InstructionContext): void {
  const dataReader = sectionReader(sections, WasmSection.Data);
  const dataWriter = new Writer();
  const segments = dataReader.u32();
  dataWriter.u32(segments);
  for (let i = 0; i < segments; i++) {
    const flags = dataReader.u32();
    if (flags > WasmDataSegment.ActiveMemory) fail("unsupported data segment flags");
    dataWriter.u32(flags);
    if (flags === WasmDataSegment.ActiveMemory) {
      memoryIndex(dataReader);
      dataWriter.u32(0);
    }
    if (flags !== WasmDataSegment.Passive) instructions(dataReader, dataWriter, context, true);
    const length = dataReader.u32();
    dataWriter.u32(length);
    dataWriter.bytes(dataReader.take(length));
  }
  dataReader.done();
  if (sections.has(WasmSection.Data)) sections.set(WasmSection.Data, dataWriter.finish());
  const count = sections.get(WasmSection.DataCount);
  if (count) {
    const reader = new Reader(count);
    if (reader.u32() !== segments) fail("data count mismatch");
    reader.done();
  }
}

function writeModule(sections: Sections, capacity: number): Uint8Array<ArrayBuffer> {
  const output = new Writer(capacity);
  output.bytes(HEADER);
  for (const id of SECTION_ORDER) {
    const data = sections.get(id);
    if (!data) continue;
    output.byte(id);
    output.u32(data.length);
    output.bytes(data);
  }
  const result = output.finish();
  if (!WebAssembly.validate(result)) fail("rewritten module failed validation");
  return result;
}

/** Rewrite a private synchronous snapshot without copying it again. */
export function rewriteInterruptsOwned(
  bytes: Uint8Array<ArrayBuffer>,
  options: InterruptRewriteOptions = {},
): Uint8Array<ArrayBuffer> {
  const settings = rewriteSettings(options);
  const { interval, supervised, addedImports } = settings;
  if (!WebAssembly.validate(bytes)) fail("original module is not valid WebAssembly");
  const sections = readSections(bytes);

  const originalStart = readOriginalStart(sections);
  const originalTypes = rewriteTypeSection(
    sectionReader(sections, WasmSection.Type),
    supervised,
    false,
  );
  const imports = rewriteImportSection(
    sectionReader(sections, WasmSection.Import),
    originalTypes.functionTypes,
    supervised,
  );
  const importedStartIndex =
    originalStart !== undefined && originalStart < imports.importedFunctions
      ? originalStart
      : undefined;
  const definedStartBodyIndex =
    originalStart !== undefined && originalStart >= imports.importedFunctions
      ? originalStart - imports.importedFunctions
      : undefined;
  const {
    functionTypes,
    bytes: types,
    voidTypeIndex,
  } = importedStartIndex === undefined
    ? originalTypes
    : rewriteTypeSection(sectionReader(sections, WasmSection.Type), supervised, true);
  sections.set(WasmSection.Type, types);
  sections.set(WasmSection.Import, imports.bytes);

  const functionCount = rewriteFunctionSection(
    sections,
    supervised,
    functionTypes.length,
    importedStartIndex === undefined ? undefined : voidTypeIndex,
  );
  validateTables(sectionReader(sections, WasmSection.Table));
  validateMemories(sectionReader(sections, WasmSection.Memory), imports, supervised);
  const tags = imports.tags + tagSection(sectionReader(sections, WasmSection.Tag), functionTypes);

  const globalReader = sectionReader(sections, WasmSection.Global);
  const definedGlobals = globalReader.u32();
  const { importedFunctions } = imports;
  const firstWaitWrapper = importedFunctions + addedImports + functionCount;
  const startWrapperOffset = supervised ? 2 : 0;
  const startWrapperIndex =
    importedStartIndex === undefined ? undefined : firstWaitWrapper + startWrapperOffset;
  const context: InstructionContext = {
    importedFunctions,
    addedImports,
    waits: supervised ? { wait32: firstWaitWrapper, wait64: firstWaitWrapper + 1 } : null,
    tags,
    checkpoint: checkpoint(imports.globals + definedGlobals, importedFunctions, interval),
  };
  sections.set(
    WasmSection.Global,
    rewriteGlobalSection(globalReader, definedGlobals, context, interval),
  );
  rewriteExportSection(sections, context);
  rewriteStartSection(sections, context, startWrapperIndex);
  rewriteElementSection(sections, context);
  rewriteCodeSection(
    sections,
    context,
    functionCount,
    settings,
    definedStartBodyIndex,
    importedStartIndex,
  );
  rewriteDataSection(sections, context);
  return writeModule(sections, bytes.length + 256);
}
