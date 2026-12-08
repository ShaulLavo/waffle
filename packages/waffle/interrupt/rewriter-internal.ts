import { decodeWasmLimits } from "../memory/limits.ts";

// Bump on every edit. interrupt-transform-pin.test.ts binds this revision to the implementation.
export const INTERRUPT_REWRITER_REVISION = 18;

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
export type InterruptRewriteProfile = "ordinary" | "supervised-thread";
type InterruptCheckpointPolicy = "countdown" | "entry";

export const INTERRUPT_INTERVAL = 4096;
export const INTERRUPT_POLICY = "countdown" as const satisfies InterruptCheckpointPolicy;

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
const SECTION_ORDER = [1, 2, 3, 4, 5, 13, 6, 7, 8, 9, 12, 10, 11];
const FATAL_IMPORT_NAME = "__waffle_fatal";

interface FunctionSignature {
  readonly params: readonly number[];
  readonly results: readonly number[];
}

const runtimeProcSignatures = new Map<string, FunctionSignature>([
  ["getpid", { params: [], results: [0x7f] }],
  ["process_id", { params: [], results: [0x7f] }],
  ["parent_process_id", { params: [], results: [0x7f] }],
  ["cwd", { params: [0x7f, 0x7f], results: [0x7f] }],
  ["access_start", { params: [0x7f, 0x7f, 0x7f, 0x7f, 0x7f], results: [0x7f] }],
  ["access_take", { params: [0x7f], results: [0x7f] }],
  ["access_cancel", { params: [0x7f], results: [0x7f] }],
  ["spawn", { params: [0x7f, 0x7f], results: [0x7f] }],
  ["exec", { params: [0x7f, 0x7f], results: [0x7f] }],
  ["fork_begin", { params: [], results: [0x7f] }],
  ["fork_exit", { params: [0x7f], results: [0x7f] }],
  ["fork_restore", { params: [], results: [0x7f] }],
  ["spawn_error", { params: [0x7f, 0x7f, 0x7f], results: [0x7f] }],
  ["job_of", { params: [0x7f], results: [0x7f] }],
  ["pipe", { params: [0x7f], results: [0x7f] }],
  ["pipe2", { params: [0x7f, 0x7f], results: [0x7f] }],
  ["tty_openpt", { params: [0x7f, 0x7f], results: [0x7f] }],
  ["tty_open_peer", { params: [0x7f, 0x7f, 0x7f], results: [0x7f] }],
  ["tty_ioctl", { params: [0x7f, 0x7f, 0x7f], results: [0x7f] }],
  ["dup", { params: [0x7f], results: [0x7f] }],
  ["fd_dup", { params: [0x7f, 0x7f, 0x7f], results: [0x7f] }],
  ["fd_cloexec", { params: [0x7f, 0x7f], results: [0x7f] }],
  ["fd_kind", { params: [0x7f], results: [0x7f] }],
  ["inherited_fd", { params: [0x7f], results: [0x7f] }],
  ["fd_reopen", { params: [0x7f, 0x7f, 0x7f, 0x7e, 0x7f], results: [0x7f] }],
  ["read", { params: [0x7f, 0x7f, 0x7f], results: [0x7f] }],
  ["write", { params: [0x7f, 0x7f, 0x7f], results: [0x7f] }],
  ["wait", { params: [0x7f, 0x7f], results: [0x7f] }],
  ["wait_pid", { params: [0x7f, 0x7f, 0x7f], results: [0x7f] }],
  ["wait_job", { params: [0x7f, 0x7f, 0x7f], results: [0x7f] }],
  ["kill", { params: [0x7f, 0x7f], results: [0x7f] }],
  ["kill_job", { params: [0x7f, 0x7f], results: [0x7f] }],
  ["setpgid", { params: [0x7f, 0x7f], results: [0x7f] }],
  ["setsid", { params: [], results: [0x7f] }],
  ["getpgid", { params: [0x7f], results: [0x7f] }],
  ["getsid", { params: [0x7f], results: [0x7f] }],
  ["kill_group", { params: [0x7f, 0x7f], results: [0x7f] }],
  ["probe_process", { params: [0x7f], results: [0x7f] }],
  ["start_status", { params: [0x7f], results: [0x7f] }],
  ["poll", { params: [0x7f, 0x7f, 0x7f, 0x7f], results: [0x7f] }],
  ["interrupted", { params: [], results: [0x7f] }],
  ["signal", { params: [0x7f, 0x7f], results: [0x7f] }],
  ["default_signal", { params: [0x7f], results: [0x7f] }],
  ["signal_mask", { params: [0x7f, 0x7f, 0x7f], results: [0x7f] }],
  ["signal_pending", { params: [0x7f], results: [0x7f] }],
]);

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
    case 0x7f:
    case 0x7e:
    case 0x7d:
    case 0x7c: // numeric
    case 0x7b: // v128
    case 0x69: // exnref
    case 0x70:
    case 0x6f: // untyped funcref/externref
      return reader.bytes[reader.position - 1]!;
    default:
      fail("unsupported value type (GC or typed reference)");
  }
}

function functionSignatureMatches(
  signature: FunctionSignature | undefined,
  expected: FunctionSignature,
): boolean {
  if (!signature) return false;
  if (signature.params.length !== expected.params.length) return false;
  if (signature.results.length !== expected.results.length) return false;
  for (let index = 0; index < signature.params.length; index++)
    if (signature.params[index] !== expected.params[index]) return false;
  for (let index = 0; index < signature.results.length; index++)
    if (signature.results[index] !== expected.results[index]) return false;
  return true;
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
  return namespace === "env" && name === "memory" && flags === 3 ? 1 : 0;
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
    if (namespace === "runtime_proc") {
      if (kind !== 0) fail(`runtime_proc.${name} must be a function import`);
      const typeIndex = reader.u32();
      const expected = runtimeProcSignatures.get(name);
      if (name === FATAL_IMPORT_NAME || !expected) fail(`unsupported runtime_proc import ${name}`);
      if (!functionSignatureMatches(functionTypes[typeIndex], expected))
        fail(`invalid runtime_proc.${name} signature`);
      importedFunctions++;
      continue;
    }
    switch (kind) {
      case 0:
        reader.u32();
        importedFunctions++;
        break;
      case 1:
        referenceType(reader);
        limits(reader, false);
        break;
      case 2:
        sharedEnvMemories += readSharedEnvMemory(reader, namespace, name);
        memories++;
        break;
      case 3:
        valueType(reader);
        if (reader.byte() > 1) fail("unsupported global mutability");
        globals++;
        break;
      case 4:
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
  if (reader.byte() !== 0) fail("unsupported tag attribute");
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
    if (kind > 3) fail("unsupported try_table catch kind");
    if (kind < 2) tagIndex(reader, tags);
    // Catch labels exclude the try_table body, but include the function label.
    if (reader.u32() > depth) fail("invalid try_table catch target");
  }
}

function referenceType(reader: Reader): void {
  const type = reader.byte();
  if (type !== 0x70 && type !== 0x6f && type !== 0x69)
    fail("unsupported typed reference or GC heap type");
}
function blockType(reader: Reader): void {
  const type = reader.signed(5);
  if (type >= 0 || [-64, -1, -2, -3, -4, -5, -16, -17, -23].includes(type)) return;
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
  if (constant && opcode !== 0x0c) fail("unsupported constant-expression instruction");
  if (SIMD_MEMORY_OPCODES.has(opcode)) {
    memoryArgument(reader);
    if (opcode >= 0x54 && opcode <= 0x5b) reader.byte();
    return;
  }
  if (opcode === 0x0c) {
    reader.take(16);
    return;
  }
  if (opcode === 0x0d) {
    reader.take(16);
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
    if (constant && ![0x0b, 0x23, 0x41, 0x42, 0x43, 0x44, 0xd0, 0xd2, 0xfd].includes(opcode)) {
      fail("unsupported constant-expression instruction");
    }
    switch (opcode) {
      case 0x1f:
        blockType(reader);
        catchTable(reader, context.tags, depth);
        depth++;
        break;
      case 0x08:
        tagIndex(reader, context.tags);
        break;
      case 0x0a: // throw_ref has no immediate
        break;
      case 0x02:
      case 0x03:
      case 0x04:
        blockType(reader);
        depth++;
        if (opcode === 0x03) {
          flush(reader.position);
          writer.bytes(context.checkpoint);
          copiedFrom = reader.position;
        }
        break;
      case 0x0b:
        if (depth === 0) {
          flush(reader.position);
          return;
        }
        depth--;
        break;
      case 0x0c:
      case 0x0d: // branches
      case 0x20:
      case 0x21:
      case 0x22: // locals
      case 0x23:
      case 0x24: // globals
      case 0x25:
      case 0x26: // tables
        reader.u32();
        break;
      case 0x0e: {
        const count = reader.u32();
        for (let i = 0; i <= count; i++) reader.u32();
        break;
      }
      case 0x10:
      case 0x12:
      case 0xd2: {
        // call, return_call, ref.func
        const index = reader.u32();
        flush(start);
        writer.byte(opcode);
        writer.u32(shifted(index, context));
        copiedFrom = reader.position;
        break;
      }
      case 0x11:
      case 0x13: // indirect calls: type index, table index
        reader.u32();
        reader.u32();
        break;
      case 0x1c: {
        const count = reader.u32();
        for (let i = 0; i < count; i++) valueType(reader);
        break;
      }
      case 0x3f:
      case 0x40:
        memoryIndex(reader);
        break;
      case 0x41:
        reader.signed(5);
        break;
      case 0x42:
        reader.signed(10);
        break; // value unused; no lossy re-encoding
      case 0x43:
        reader.take(4);
        break;
      case 0x44:
        reader.take(8);
        break;
      case 0xfd:
        simdInstruction(reader, constant);
        break;
      case 0xd0: {
        // Unlike a table's reftype byte, ref.null carries signed LEB33.
        // Accept its legal padded encodings, but never concrete/GC heap types.
        const heapType = reader.signed(5);
        if (heapType !== -16 && heapType !== -17 && heapType !== -23)
          fail("unsupported typed reference or GC heap type");
        break;
      }
      case 0xfc: {
        const sub = reader.u32();
        switch (sub) {
          case 0:
          case 1:
          case 2:
          case 3:
          case 4:
          case 5:
          case 6:
          case 7:
            break; // trunc_sat
          case 8:
            reader.u32();
            memoryIndex(reader);
            break; // memory.init
          case 9:
          case 13:
            reader.u32();
            break; // data.drop, elem.drop
          case 10:
            memoryIndex(reader);
            memoryIndex(reader);
            break;
          case 11:
            memoryIndex(reader);
            break;
          case 12:
          case 14:
            reader.u32();
            reader.u32();
            break; // table.init/copy
          case 15:
          case 16:
          case 17:
            reader.u32();
            break; // table.grow/size/fill
          default:
            fail(`unsupported bulk/numeric opcode 0xfc:${sub}`);
        }
        break;
      }
      case 0xfe:
        copiedFrom = atomicInstruction(reader, writer, context, start, copiedFrom);
        break;
      // Exact no-immediate core instructions. Numeric 0x45..0xc4 is the
      // contiguous MVP + sign-extension range; no proposal prefixes live here.
      case 0x00:
      case 0x01:
      case 0x05:
      case 0x0f:
      case 0x1a:
      case 0x1b:
      case 0xd1:
        break;
      default:
        if (opcode >= 0x28 && opcode <= 0x3e) memoryArgument(reader);
        else if (opcode < 0x45 || opcode > 0xc4) {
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
  if (sub === 1 || sub === 2) {
    if (!context.waits) fail("atomic.wait is unbounded and unsupported");
    if (reader.u32() !== (sub === 1 ? 2 : 3)) fail("invalid atomic.wait alignment");
    const offset = reader.u32();
    writer.bytes(reader.bytes.subarray(copiedFrom, start));
    writer.byte(0x41);
    writer.i32(offset | 0);
    writer.byte(0x10);
    writer.u32(sub === 1 ? context.waits.wait32 : context.waits.wait64);
    return reader.position;
  }
  if (sub === 3) {
    if (reader.byte() !== 0) fail("unknown atomic.fence flags");
  } else if (sub === 0 || (sub >= 0x10 && sub <= 0x4e)) {
    memoryArgument(reader);
  } else fail(`unsupported atomic opcode 0xfe:${sub}`);
  return copiedFrom;
}

function checkpoint(global: number, hostFunction: number, interval: number): Uint8Array {
  const writer = new Writer();
  writer.byte(0x23);
  writer.u32(global); // global.get counter
  writer.byte(0x41);
  writer.i32(1);
  writer.byte(0x6b); // i32.sub
  writer.byte(0x24);
  writer.u32(global);
  writer.byte(0x23);
  writer.u32(global);
  writer.byte(0x45); // i32.eqz
  writer.byte(0x04);
  writer.byte(0x40); // if void
  writer.byte(0x41);
  writer.i32(interval);
  writer.byte(0x24);
  writer.u32(global); // reset before reentrant host call
  writer.bytes(hostCheck(hostFunction));
  writer.byte(0x0b);
  return writer.finish();
}
function hostCheck(hostFunction: number): Uint8Array {
  const writer = new Writer();
  writer.byte(0x10);
  writer.u32(hostFunction);
  writer.byte(0x04);
  writer.byte(0x40); // if returned signal != 0
  writer.byte(0x00); // unreachable
  writer.byte(0x0b);
  return writer.finish();
}

function appendFunctionImport(writer: Writer, name: string, type: number): void {
  writer.name("runtime_proc");
  writer.name(name);
  writer.byte(0);
  writer.u32(type);
}

function appendWaitWrapper(code: Writer, hostFunction: number): void {
  const writer = new Writer();
  writer.bytes(new Uint8Array([1, 1, 0x7f])); // one i32 result local
  for (let index = 0; index < 4; index++) {
    writer.byte(0x20);
    writer.u32(index);
  }
  writer.byte(0x10);
  writer.u32(hostFunction);
  writer.bytes(
    new Uint8Array([
      0x22,
      4,
      0x41,
      0,
      0x48, // local.tee result; i32.const 0; i32.lt_s
      0x04,
      0x40,
      0x00,
      0x0b, // if void; unreachable; end
      0x20,
      4,
      0x0b,
    ]),
  );
  const body = writer.finish();
  code.u32(body.length);
  code.bytes(body);
}

function rewriteSettings(options: InterruptRewriteOptions) {
  const profile = options.profile ?? "ordinary";
  if (profile !== "ordinary" && profile !== "supervised-thread") fail("unknown rewrite profile");
  const supervised = profile === "supervised-thread";
  const addedImports = supervised ? 3 : 1;
  const interval = options.interval ?? INTERRUPT_INTERVAL;
  const policy = options.policy ?? INTERRUPT_POLICY;
  if (!Number.isInteger(interval) || interval < 1 || interval > 0x7fffffff)
    fail("interval must be a positive i32");
  if (policy !== "countdown" && policy !== "entry") fail("unknown checkpoint policy");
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
  writer.byte(0x10);
  writer.u32(targetImport);
  writer.byte(0x0b);
  const body = writer.finish();
  code.u32(body.length);
  code.bytes(body);
}

function readOriginalStart(sections: Sections): number | undefined {
  const start = sections.get(8);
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
    if (reader.byte() !== 0x60) fail("unsupported GC recursive/subtype definition");
    functionTypes.push({ params: valueTypes(reader), results: valueTypes(reader) });
  }
  reader.done();
  const extra = (supervised ? 3 : 1) + (needVoidType ? 1 : 0);
  const writer = new Writer();
  writer.u32(count + extra);
  writer.bytes(reader.bytes.subarray(start));
  writer.bytes(new Uint8Array([0x60, 0, 1, 0x7f]));
  if (supervised) {
    writer.bytes(new Uint8Array([0x60, 4, 0x7f, 0x7f, 0x7e, 0x7f, 1, 0x7f]));
    writer.bytes(new Uint8Array([0x60, 4, 0x7f, 0x7e, 0x7e, 0x7f, 1, 0x7f]));
  }
  const voidTypeIndex = count + (supervised ? 3 : 1);
  if (needVoidType) writer.bytes(new Uint8Array([0x60, 0, 0]));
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
    appendFunctionImport(writer, "__waffle_wait32", functionTypes.length + 1);
    appendFunctionImport(writer, "__waffle_wait64", functionTypes.length + 2);
  }
  return { ...summary, bytes: writer.finish() };
}

type Sections = Map<number, Uint8Array>;

function checkCustomSection(data: Uint8Array): void {
  const name = new Reader(data).name();
  if (
    name === "linking" ||
    name === "dylink" ||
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
    if (id === 0) {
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
  const functionReader = sectionReader(sections, 3);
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
    sections.set(3, writer.finish());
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
    if (globalReader.byte() > 1) fail("unsupported global mutability");
    globalWriter.bytes(globalReader.bytes.subarray(start, globalReader.position));
    instructions(globalReader, globalWriter, context, true);
  }
  globalReader.done();
  globalWriter.byte(0x7f);
  globalWriter.byte(1); // private mutable i32
  globalWriter.byte(0x41);
  globalWriter.i32(interval);
  globalWriter.byte(0x0b);
  return globalWriter.finish();
}

function rewriteExportSection(sections: Sections, context: InstructionContext): void {
  const exportReader = sectionReader(sections, 7);
  const exportWriter = new Writer();
  const exportCount = exportReader.u32();
  exportWriter.u32(exportCount);
  for (let i = 0; i < exportCount; i++) {
    const start = exportReader.position;
    exportReader.name();
    const kind = exportReader.byte();
    if (kind > 4) fail("unsupported export kind");
    exportWriter.bytes(exportReader.bytes.subarray(start, exportReader.position));
    const index = exportReader.u32();
    if (kind === 4 && index >= context.tags) fail("invalid exported tag index");
    exportWriter.u32(kind === 0 ? shifted(index, context) : index);
  }
  exportReader.done();
  if (sections.has(7)) sections.set(7, exportWriter.finish());
}

function rewriteStartSection(
  sections: Sections,
  context: InstructionContext,
  startWrapperIndex?: number,
): void {
  const start = sections.get(8);
  if (!start) return;
  const reader = new Reader(start);
  const target = reader.u32();
  reader.done();
  const writer = new Writer();
  writer.u32(startWrapperIndex ?? shifted(target, context));
  sections.set(8, writer.finish());
}

function rewriteElementSegment(
  elementReader: Reader,
  elementWriter: Writer,
  context: InstructionContext,
): void {
  const flags = elementReader.u32();
  if (flags > 7) fail("unsupported element segment flags");
  elementWriter.u32(flags);
  if (flags === 2 || flags === 6) elementWriter.u32(elementReader.u32());
  if (flags === 0 || flags === 2 || flags === 4 || flags === 6)
    instructions(elementReader, elementWriter, context, true);
  if (flags === 1 || flags === 2 || flags === 3) {
    if (elementReader.byte() !== 0) fail("unsupported element kind");
    elementWriter.byte(0);
  }
  if (flags === 5 || flags === 6 || flags === 7) {
    const start = elementReader.position;
    referenceType(elementReader);
    elementWriter.bytes(elementReader.bytes.subarray(start, elementReader.position));
  }
  const count = elementReader.u32();
  elementWriter.u32(count);
  for (let j = 0; j < count; j++) {
    if (flags < 4) elementWriter.u32(shifted(elementReader.u32(), context));
    else instructions(elementReader, elementWriter, context, true);
  }
}

function rewriteElementSection(sections: Sections, context: InstructionContext): void {
  const elementReader = sectionReader(sections, 9);
  const elementWriter = new Writer();
  const elementCount = elementReader.u32();
  elementWriter.u32(elementCount);
  for (let i = 0; i < elementCount; i++) {
    rewriteElementSegment(elementReader, elementWriter, context);
  }
  elementReader.done();
  if (sections.has(9)) sections.set(9, elementWriter.finish());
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
  const codeReader = sectionReader(sections, 10);
  const codeWriter = new Writer(sections.get(10)?.length);
  const bodies = codeReader.u32();
  if (bodies !== functionCount) fail("function/code count mismatch");
  const addedBodies = (supervised ? 2 : 0) + (importedStartIndex === undefined ? 0 : 1);
  codeWriter.u32(bodies + addedBodies);
  const entry = policy === "entry" ? hostCheck(importedFunctions) : context.checkpoint;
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
  if (sections.has(10) || addedBodies > 0) sections.set(10, codeWriter.finish());
}

function rewriteDataSection(sections: Sections, context: InstructionContext): void {
  const dataReader = sectionReader(sections, 11);
  const dataWriter = new Writer();
  const segments = dataReader.u32();
  dataWriter.u32(segments);
  for (let i = 0; i < segments; i++) {
    const flags = dataReader.u32();
    if (flags > 2) fail("unsupported data segment flags");
    dataWriter.u32(flags);
    if (flags === 2) {
      memoryIndex(dataReader);
      dataWriter.u32(0);
    }
    if (flags !== 1) instructions(dataReader, dataWriter, context, true);
    const length = dataReader.u32();
    dataWriter.u32(length);
    dataWriter.bytes(dataReader.take(length));
  }
  dataReader.done();
  if (sections.has(11)) sections.set(11, dataWriter.finish());
  const count = sections.get(12);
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
  const originalTypes = rewriteTypeSection(sectionReader(sections, 1), supervised, false);
  const imports = rewriteImportSection(
    sectionReader(sections, 2),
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
    : rewriteTypeSection(sectionReader(sections, 1), supervised, true);
  sections.set(1, types);
  sections.set(2, imports.bytes);

  const functionCount = rewriteFunctionSection(
    sections,
    supervised,
    functionTypes.length,
    importedStartIndex === undefined ? undefined : voidTypeIndex,
  );
  validateTables(sectionReader(sections, 4));
  validateMemories(sectionReader(sections, 5), imports, supervised);
  const tags = imports.tags + tagSection(sectionReader(sections, 13), functionTypes);

  const globalReader = sectionReader(sections, 6);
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
  sections.set(6, rewriteGlobalSection(globalReader, definedGlobals, context, interval));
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
