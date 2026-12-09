// Layer 3 fail-closed Wasm binary verifier for Waffle's opt-in C fork-to-exec profile.
import assert from "node:assert/strict";
import {
  WASM_FUNC_TYPE,
  WasmAtomic,
  WasmCatch,
  WasmImportKind,
  WasmMisc,
  WasmOp,
  WasmSection,
  WasmSignedType,
  WasmSimd,
  WasmValType,
  WasmForkImport,
  WasmImportModule,
  WasmDataSegment,
  WasmElemSegment,
  WasmMutability,
} from "./wasm-format.ts";

export interface FunctionSignature {
  readonly params: readonly number[];
  readonly results: readonly number[];
}

export const forkImportSignatures: ReadonlyMap<string, FunctionSignature> = new Map([
  [WasmForkImport.Begin, { params: [], results: [WasmValType.I32] }],
  [WasmForkImport.Exit, { params: [WasmValType.I32], results: [WasmValType.I32] }],
  [WasmForkImport.Restore, { params: [], results: [WasmValType.I32] }],
]);
export const forkProfileImports = [
  WasmForkImport.Begin,
  WasmForkImport.Restore,
  WasmForkImport.Exit,
] as const;
const TAG_ATTRIBUTE_EXCEPTION = 0;
const ELEM_KIND_FUNCREF = 0;
const ELEM_MODE_MASK = 3;
const ELEM_MODE_PASSIVE = 1;

const NameSubsection = { Function: 1, Global: 7 } as const;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class BinaryReader {
  offset = 0;
  readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }
  byte(): number {
    const value = this.bytes[this.offset++];
    assert.ok(value !== undefined, "truncated Wasm byte");
    return value;
  }
  integer(): number {
    let value = 0;
    let shift = 0;
    for (;;) {
      const byte = this.bytes[this.offset++];
      assert.ok(byte !== undefined, "truncated Wasm integer");
      value += (byte & 127) * 2 ** shift;
      assert.ok(value <= 0xffff_ffff, "oversized Wasm integer");
      if (!(byte & 128)) return value;
      shift += 7;
      assert.ok(shift < 35, "oversized Wasm integer");
    }
  }
  signed(maxBytes: number): number {
    let result = 0;
    let multiplier = 1;
    for (let count = 0; count < maxBytes; count++) {
      const byte = this.byte();
      result += (byte & 127) * multiplier;
      multiplier *= 128;
      if (!(byte & 128)) return byte & 64 ? result - multiplier : result;
    }
    throw new Error("oversized signed Wasm integer");
  }
  slice(length: number): Uint8Array {
    const start = this.offset;
    this.offset += length;
    assert.ok(this.offset <= this.bytes.length, "truncated Wasm section");
    return this.bytes.subarray(start, this.offset);
  }
  name(): string {
    return utf8Decoder.decode(this.slice(this.integer()));
  }
}

const simdMemoryOpcodes = new Set([
  0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x54, 0x55, 0x56, 0x57,
  0x58, 0x59, 0x5a, 0x5b, 0x5c, 0x5d,
]);
const simdLoadOpcodes = new Set([
  0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x54, 0x55, 0x56, 0x57, 0x5c,
  0x5d,
]);
const simdLaneOpcodes = new Set([
  0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x21, 0x22,
]);
const simdUnaryOpcodes = new Set([
  0x0f, 0x10, 0x11, 0x12, 0x13, 0x14, 0x4d, 0x53, 0x5e, 0x5f, 0x60, 0x61, 0x62, 0x63, 0x64, 0x67,
  0x68, 0x69, 0x6a, 0x7c, 0x7d, 0x7e, 0x7f, 0x80, 0x81, 0x82, 0x83, 0x87, 0x88, 0x89, 0x8a, 0xa0,
  0xa1, 0xa3, 0xa7, 0xa8, 0xa9, 0xaa, 0xc0, 0xc1, 0xc3, 0xc7, 0xc8, 0xc9, 0xca, 0xe0, 0xe1, 0xe3,
  0xec, 0xed, 0xef, 0xf8, 0xf9, 0xfa, 0xfb, 0xfc, 0xfd, 0xfe, 0xff,
]);
const simdNoImmediateRanges: readonly (readonly [number, number])[] = [
  [0x0e, 0x14],
  [0x23, 0x53],
  [0x5e, 0x7f],
  [0x80, 0x99],
  [0x9b, 0x9f],
  [0xa0, 0xa1],
  [0xa3, 0xa4],
  [0xa7, 0xae],
  [0xb1, 0xb1],
  [0xb5, 0xba],
  [0xbc, 0xc1],
  [0xc3, 0xc4],
  [0xc7, 0xce],
  [0xd1, 0xd1],
  [0xd5, 0xe1],
  [0xe3, 0xed],
  [0xef, 0xff],
];
const legacyEhOpcodes = new Set([0x06, 0x07, 0x09, 0x18, 0x19]);

const VALUE_TYPES: ReadonlySet<number> = new Set([
  WasmValType.I32,
  WasmValType.I64,
  WasmValType.F32,
  WasmValType.F64,
  WasmValType.V128,
  WasmValType.ExnRef,
  WasmValType.FuncRef,
  WasmValType.ExternRef,
]);

function readValueType(reader: BinaryReader, path: string): number {
  const value = reader.byte();
  if (VALUE_TYPES.has(value)) return value;
  throw new Error(`${path}: unsupported Wasm value type 0x${value.toString(16)}`);
}

export interface BlockArity {
  readonly params: number;
  readonly results: number;
}

const VALUE_BLOCK_TYPES: ReadonlySet<number> = new Set([
  WasmSignedType.I32,
  WasmSignedType.I64,
  WasmSignedType.F32,
  WasmSignedType.F64,
  WasmSignedType.V128,
  WasmSignedType.FuncRef,
  WasmSignedType.ExternRef,
  WasmSignedType.ExnRef,
]);

function readBlockArity(
  reader: BinaryReader,
  path: string,
  types: readonly FunctionSignature[],
): BlockArity {
  const type = reader.signed(5);
  if (type === WasmSignedType.Void) return { params: 0, results: 0 };
  if (VALUE_BLOCK_TYPES.has(type)) return { params: 0, results: 1 };
  if (type >= 0) {
    const sig = types[type];
    assert.ok(sig !== undefined, `${path}: invalid block type index ${type}`);
    return { params: sig.params.length, results: sig.results.length };
  }
  throw new Error(`${path}: unsupported Wasm block type ${type}`);
}

function skipMemoryArg(reader: BinaryReader, path: string): void {
  const align = reader.integer();
  assert.ok(align < 64, `${path}: multi-memory or unknown memory argument flags`);
  reader.integer();
}

function skipLimits(reader: BinaryReader, path: string, sharedAllowed: boolean): void {
  const flags = reader.byte();
  const maxAllowed = sharedAllowed ? 3 : 1;
  assert.ok(flags <= maxAllowed, `${path}: unsupported Wasm limits flags ${flags}`);
  reader.integer();
  if (flags & 1) reader.integer();
}

function skipConstExpr(reader: BinaryReader, path: string, addressTaken: Set<number>): void {
  for (;;) {
    const opcode = reader.byte();
    if (opcode === WasmOp.End) return;
    if (opcode === WasmOp.I32Const || opcode === WasmOp.RefNull) {
      reader.signed(5);
      continue;
    }
    if (opcode === WasmOp.I64Const) {
      reader.signed(10);
      continue;
    }
    if (opcode === WasmOp.F32Const) {
      reader.slice(4);
      continue;
    }
    if (opcode === WasmOp.F64Const) {
      reader.slice(8);
      continue;
    }
    if (opcode === WasmOp.GlobalGet) {
      reader.integer();
      continue;
    }
    if (opcode === WasmOp.RefFunc) {
      addressTaken.add(reader.integer());
      continue;
    }
    if (opcode === WasmOp.PrefixSimd) {
      const sub = reader.integer();
      assert.equal(
        sub,
        WasmSimd.V128Const,
        `${path}: unsupported SIMD constant-expression opcode 0xfd:${sub}`,
      );
      reader.slice(16);
      continue;
    }
    if (
      opcode === WasmOp.I32Add ||
      opcode === WasmOp.I32Sub ||
      opcode === WasmOp.I32Mul ||
      opcode === WasmOp.I64Add ||
      opcode === WasmOp.I64Sub ||
      opcode === WasmOp.I64Mul
    ) {
      continue;
    }
    throw new Error(`${path}: unsupported constant-expression opcode 0x${opcode.toString(16)}`);
  }
}

function signatureMatches(
  actual: FunctionSignature | undefined,
  expected: FunctionSignature,
): boolean {
  if (!actual) return false;
  if (actual.params.length !== expected.params.length) return false;
  if (actual.results.length !== expected.results.length) return false;
  for (let index = 0; index < actual.params.length; index++) {
    if (actual.params[index] !== expected.params[index]) return false;
  }
  for (let index = 0; index < actual.results.length; index++) {
    if (actual.results[index] !== expected.results[index]) return false;
  }
  return true;
}

function inspectTypeSection(path: string, section: BinaryReader): FunctionSignature[] {
  const count = section.integer();
  const types: FunctionSignature[] = [];
  for (let index = 0; index < count; index++) {
    assert.equal(section.byte(), WASM_FUNC_TYPE, `${path}: unsupported non-function type entry`);
    const paramCount = section.integer();
    const params: number[] = [];
    for (let param = 0; param < paramCount; param++) params.push(readValueType(section, path));
    const resultCount = section.integer();
    const results: number[] = [];
    for (let res = 0; res < resultCount; res++) results.push(readValueType(section, path));
    types.push({ params, results });
  }
  return types;
}

interface ParsedImports {
  readonly funcTypes: number[];
  readonly tagTypes: number[];
  readonly forkBeginIndex: number;
  readonly forkRestoreIndex: number;
}

function inspectImportSection(
  path: string,
  section: BinaryReader,
  types: readonly FunctionSignature[],
): ParsedImports {
  const count = section.integer();
  const funcTypes: number[] = [];
  const tagTypes: number[] = [];
  const seenFork = new Set<string>();
  let forkBeginIndex = -1;
  let forkRestoreIndex = -1;

  for (let index = 0; index < count; index++) {
    const mod = section.name();
    const name = section.name();
    const kind = section.byte();
    const expectedFork =
      mod === WasmImportModule.RuntimeProc ? forkImportSignatures.get(name) : undefined;
    if (expectedFork) {
      assert.equal(
        kind,
        WasmImportKind.Function,
        `${path}: runtime_proc.${name} must be a function import`,
      );
      assert.ok(!seenFork.has(name), `${path}: duplicate runtime_proc.${name} import`);
      const typeIndex = section.integer();
      assert.ok(
        signatureMatches(types[typeIndex], expectedFork),
        `${path}: invalid runtime_proc.${name} signature`,
      );
      if (name === WasmForkImport.Begin) forkBeginIndex = funcTypes.length;
      if (name === WasmForkImport.Restore) forkRestoreIndex = funcTypes.length;
      funcTypes.push(typeIndex);
      seenFork.add(name);
      continue;
    }
    if (kind === WasmImportKind.Function) {
      funcTypes.push(section.integer());
      continue;
    }
    if (kind === WasmImportKind.Table)
      throw new Error(`${path}: fork profile forbids imported table ${mod}.${name}`);
    if (kind === WasmImportKind.Memory) {
      skipLimits(section, path, true);
      continue;
    }
    if (kind === WasmImportKind.Global)
      throw new Error(`${path}: fork profile forbids imported global ${mod}.${name}`);
    if (kind === WasmImportKind.Tag) {
      assert.equal(section.byte(), TAG_ATTRIBUTE_EXCEPTION, `${path}: unsupported tag attribute`);
      tagTypes.push(section.integer());
      continue;
    }
    throw new Error(`${path}: unsupported import kind ${kind}`);
  }
  for (const name of forkProfileImports) {
    assert.ok(seenFork.has(name), `${path}: fork guest is missing runtime_proc.${name}`);
  }
  return { funcTypes, tagTypes, forkBeginIndex, forkRestoreIndex };
}

function inspectFunctionSection(section: BinaryReader, funcTypes: number[]): void {
  const count = section.integer();
  for (let index = 0; index < count; index++) funcTypes.push(section.integer());
}

function inspectTagSection(path: string, section: BinaryReader, tagTypes: number[]): void {
  const count = section.integer();
  for (let index = 0; index < count; index++) {
    assert.equal(section.byte(), 0, `${path}: unsupported tag attribute`);
    tagTypes.push(section.integer());
  }
}

function inspectGlobalSection(
  path: string,
  section: BinaryReader,
  addressTaken: Set<number>,
): number {
  const count = section.integer();
  let mutableIndex = -1;
  for (let index = 0; index < count; index++) {
    const valueType = readValueType(section, path);
    const mutable = section.byte();
    assert.ok(
      mutable === WasmMutability.Const || mutable === WasmMutability.Var,
      `${path}: invalid global mutability ${mutable}`,
    );
    skipConstExpr(section, path, addressTaken);
    if (mutable === WasmMutability.Const) continue;
    assert.equal(
      mutableIndex,
      -1,
      `${path}: fork profile allows only __stack_pointer as a mutable global (found second mutable global ${index})`,
    );
    assert.equal(
      valueType,
      WasmValType.I32,
      `${path}: fork profile mutable global ${index} must be i32 __stack_pointer`,
    );
    mutableIndex = index;
  }
  return mutableIndex;
}

function skipFuncIdxVec(section: BinaryReader, addressTaken: Set<number>): void {
  const count = section.integer();
  for (let index = 0; index < count; index++) addressTaken.add(section.integer());
}

function skipConstExprVec(path: string, section: BinaryReader, addressTaken: Set<number>): void {
  const count = section.integer();
  for (let index = 0; index < count; index++) skipConstExpr(section, path, addressTaken);
}

function inspectElementSection(
  path: string,
  section: BinaryReader,
  addressTaken: Set<number>,
): void {
  const count = section.integer();
  for (let index = 0; index < count; index++) {
    const flags = section.integer();
    assert.ok(
      flags <= WasmElemSegment.DeclarativeExprs,
      `${path}: unsupported element segment flags ${flags}`,
    );
    assert.notEqual(
      flags & ELEM_MODE_MASK,
      ELEM_MODE_PASSIVE,
      `${path}: fork profile forbids passive element segments`,
    );
    if (flags === WasmElemSegment.ActiveFuncs) {
      skipConstExpr(section, path, addressTaken);
      skipFuncIdxVec(section, addressTaken);
      continue;
    }
    if (flags === WasmElemSegment.ActiveTableFuncs) {
      section.integer();
      skipConstExpr(section, path, addressTaken);
      assert.equal(section.byte(), ELEM_KIND_FUNCREF, `${path}: unsupported element kind`);
      skipFuncIdxVec(section, addressTaken);
      continue;
    }
    if (flags === WasmElemSegment.DeclarativeFuncs) {
      assert.equal(section.byte(), ELEM_KIND_FUNCREF, `${path}: unsupported element kind`);
      skipFuncIdxVec(section, addressTaken);
      continue;
    }
    if (flags === WasmElemSegment.ActiveExprs) {
      skipConstExpr(section, path, addressTaken);
      skipConstExprVec(path, section, addressTaken);
      continue;
    }
    if (flags === WasmElemSegment.ActiveTableExprs) {
      section.integer();
      skipConstExpr(section, path, addressTaken);
      readValueType(section, path);
      skipConstExprVec(path, section, addressTaken);
      continue;
    }
    readValueType(section, path);
    skipConstExprVec(path, section, addressTaken);
  }
}

function inspectDataSection(
  path: string,
  section: BinaryReader,
  addressTaken: Set<number>,
): void {
  const count = section.integer();
  for (let index = 0; index < count; index++) {
    const flags = section.integer();
    assert.notEqual(
      flags,
      WasmDataSegment.Passive,
      `${path}: fork profile forbids passive data segments`,
    );
    assert.ok(
      flags === WasmDataSegment.Active || flags === WasmDataSegment.ActiveMemory,
      `${path}: unsupported data segment flags ${flags}`,
    );
    if (flags === WasmDataSegment.ActiveMemory) section.integer();
    skipConstExpr(section, path, addressTaken);
    section.slice(section.integer());
  }
}

function inspectExportSection(
  section: BinaryReader,
  exportedFuncs: Set<number>,
  exportedGlobals: { index: number; name: string }[],
): void {
  const count = section.integer();
  for (let index = 0; index < count; index++) {
    const name = section.name();
    const kind = section.byte();
    const target = section.integer();
    if (kind === WasmImportKind.Function) exportedFuncs.add(target);
    else if (kind === WasmImportKind.Global) exportedGlobals.push({ index: target, name });
  }
}

function inspectNameSubsection(data: BinaryReader, target: Map<number, string>): void {
  const count = data.integer();
  for (let index = 0; index < count; index++) {
    const itemIndex = data.integer();
    target.set(itemIndex, data.name());
  }
}

function inspectCustomSection(
  section: BinaryReader,
  funcNames: Map<number, string>,
  globalNames: Map<number, string>,
): void {
  if (section.name() !== "name") return;
  while (section.offset < section.bytes.length) {
    const kind = section.integer();
    const payload = new BinaryReader(section.slice(section.integer()));
    if (kind === NameSubsection.Function) inspectNameSubsection(payload, funcNames);
    else if (kind === NameSubsection.Global) inspectNameSubsection(payload, globalNames);
  }
}

function verifyStackPointerIdentity(
  path: string,
  stackPointerGlobal: number,
  globalNames: ReadonlyMap<number, string>,
  exportedGlobals: readonly { readonly index: number; readonly name: string }[],
): void {
  for (const [index, name] of globalNames) {
    if (index === stackPointerGlobal) continue;
    assert.notEqual(
      name,
      "__stack_pointer",
      `${path}: __stack_pointer global ${index} does not match sole mutable global ${stackPointerGlobal}`,
    );
  }
  for (const entry of exportedGlobals) {
    if (entry.index === stackPointerGlobal) {
      assert.equal(
        entry.name,
        "__stack_pointer",
        `${path}: fork profile mutable global ${entry.index} must be __stack_pointer (exported as ${entry.name})`,
      );
      continue;
    }
    assert.notEqual(
      entry.name,
      "__stack_pointer",
      `${path}: exported __stack_pointer global ${entry.index} does not match sole mutable global ${stackPointerGlobal}`,
    );
  }
  if (stackPointerGlobal < 0 || globalNames.size === 0) return;
  assert.equal(
    globalNames.get(stackPointerGlobal),
    "__stack_pointer",
    `${path}: fork profile mutable global ${stackPointerGlobal} must be named __stack_pointer`,
  );
}

export type TryClauseKind = "catch" | "catch_ref" | "catch_all" | "catch_all_ref";

export interface TryTableClause {
  readonly kind: TryClauseKind;
  readonly tag?: number;
  readonly label: number;
}

/** Decoded instruction classes; the control ones keep their Wasm mnemonic. */
export const InstrKind = {
  Block: "block",
  Loop: "loop",
  If: "if",
  Else: "else",
  End: "end",
  TryTable: "try_table",
  Br: "br",
  BrIf: "br_if",
  BrTable: "br_table",
  Return: "return",
  Unreachable: "unreachable",
  Throw: "throw",
  ThrowRef: "throw_ref",
  Call: "call",
  ReturnCall: "return_call",
  CallIndirect: "call_indirect",
  ReturnCallIndirect: "return_call_indirect",
  LocalGet: "local_get",
  LocalSet: "local_set",
  LocalTee: "local_tee",
  GlobalGet: "global_get",
  GlobalSet: "global_set",
  I32Const: "i32_const",
  I32Add: "i32_add",
  I32Sub: "i32_sub",
  Select: "select",
  Drop: "drop",
  MemLoad: "mem_load",
  MemStore: "mem_store",
  MemCopy: "mem_copy",
  Other: "other",
} as const;
export type DecodedInstrKind = (typeof InstrKind)[keyof typeof InstrKind];
export type ControlKind =
  | typeof InstrKind.Block
  | typeof InstrKind.Loop
  | typeof InstrKind.If
  | typeof InstrKind.TryTable;

export interface DecodedInstr {
  readonly kind: DecodedInstrKind;
  readonly index?: number;
  readonly constValue?: number;
  readonly blockArity?: BlockArity;
  readonly clauses?: readonly TryTableClause[];
  readonly labels?: readonly number[];
  readonly pops?: number;
  readonly pushes?: number;
}

function decodePrefixedFc(path: string, reader: BinaryReader): DecodedInstr {
  const sub = reader.integer();
  if (sub <= WasmMisc.TruncSatLast) return { kind: InstrKind.Other, pops: 1, pushes: 1 };
  if (sub === WasmMisc.MemoryInit || sub === WasmMisc.DataDrop || sub === WasmMisc.ElemDrop) {
    throw new Error(`${path}: fork profile forbids passive segment instruction 0xfc:${sub}`);
  }
  if (sub === WasmMisc.MemoryCopy) {
    assert.equal(reader.integer(), 0, `${path}: multi-memory is unsupported`);
    assert.equal(reader.integer(), 0, `${path}: multi-memory is unsupported`);
    return { kind: InstrKind.MemCopy, pops: 3, pushes: 0 };
  }
  if (sub === WasmMisc.MemoryFill) {
    assert.equal(reader.integer(), 0, `${path}: multi-memory is unsupported`);
    return { kind: InstrKind.MemStore, pops: 3, pushes: 0 };
  }
  if (
    sub === WasmMisc.TableInit ||
    sub === WasmMisc.TableCopy ||
    sub === WasmMisc.TableGrow ||
    sub === WasmMisc.TableFill
  ) {
    throw new Error(`${path}: fork profile forbids mutable table instructions`);
  }
  if (sub === WasmMisc.TableSize) {
    reader.integer();
    return { kind: InstrKind.Other, pops: 0, pushes: 1 };
  }
  throw new Error(`${path}: unsupported Wasm opcode 0xfc:${sub}`);
}

function decodeSimd(path: string, reader: BinaryReader): DecodedInstr {
  const sub = reader.integer();
  if (simdMemoryOpcodes.has(sub)) {
    skipMemoryArg(reader, path);
    const hasLane = sub >= WasmSimd.LoadLaneFirst && sub <= WasmSimd.LoadLaneLast;
    if (hasLane) reader.byte();
    if (simdLoadOpcodes.has(sub))
      return { kind: InstrKind.MemLoad, pops: hasLane ? 2 : 1, pushes: 1 };
    return { kind: InstrKind.MemStore, pops: 2, pushes: 0 };
  }
  if (sub === WasmSimd.V128Const) {
    reader.slice(16);
    return { kind: InstrKind.Other, pops: 0, pushes: 1 };
  }
  if (sub === WasmSimd.Shuffle) {
    reader.slice(16);
    return { kind: InstrKind.Other, pops: 2, pushes: 1 };
  }
  if (simdLaneOpcodes.has(sub)) {
    reader.byte();
    return { kind: InstrKind.Other, pops: sub <= WasmSimd.ExtractLaneLast ? 1 : 2, pushes: 1 };
  }
  if (simdNoImmediateRanges.some(([start, end]) => sub >= start && sub <= end)) {
    if (sub === WasmSimd.Bitselect) return { kind: InstrKind.Other, pops: 3, pushes: 1 };
    return { kind: InstrKind.Other, pops: simdUnaryOpcodes.has(sub) ? 1 : 2, pushes: 1 };
  }
  throw new Error(`${path}: unsupported SIMD opcode 0xfd:${sub}`);
}

function decodeAtomic(path: string, reader: BinaryReader): DecodedInstr {
  const sub = reader.integer();
  if (sub === WasmAtomic.Fence) {
    assert.equal(reader.byte(), 0, `${path}: invalid atomic.fence flags`);
    return { kind: InstrKind.Other, pops: 0, pushes: 0 };
  }
  if (sub === WasmAtomic.Notify) {
    skipMemoryArg(reader, path);
    return { kind: InstrKind.Other, pops: 2, pushes: 1 };
  }
  if (sub === WasmAtomic.Wait32 || sub === WasmAtomic.Wait64) {
    skipMemoryArg(reader, path);
    return { kind: InstrKind.MemLoad, pops: 3, pushes: 1 };
  }
  if (sub >= WasmAtomic.LoadFirst && sub <= WasmAtomic.LoadLast) {
    skipMemoryArg(reader, path);
    return { kind: InstrKind.MemLoad, pops: 1, pushes: 1 };
  }
  if (sub >= WasmAtomic.StoreFirst && sub <= WasmAtomic.StoreLast) {
    skipMemoryArg(reader, path);
    return { kind: InstrKind.MemStore, pops: 2, pushes: 0 };
  }
  if (sub >= WasmAtomic.RmwFirst && sub <= WasmAtomic.RmwLast) {
    skipMemoryArg(reader, path);
    return { kind: InstrKind.MemLoad, pops: sub >= WasmAtomic.CmpxchgFirst ? 3 : 2, pushes: 1 };
  }
  throw new Error(`${path}: unsupported atomic opcode 0xfe:${sub}`);
}

function decodeTryTable(
  path: string,
  reader: BinaryReader,
  types: readonly FunctionSignature[],
): DecodedInstr {
  const blockArity = readBlockArity(reader, path, types);
  const count = reader.integer();
  const clauses: TryTableClause[] = [];
  for (let index = 0; index < count; index++) {
    const clause = reader.byte();
    if (clause === WasmCatch.Catch || clause === WasmCatch.CatchRef) {
      const tag = reader.integer();
      const label = reader.integer();
      clauses.push({ kind: clause === WasmCatch.Catch ? "catch" : "catch_ref", tag, label });
      continue;
    }
    if (clause === WasmCatch.CatchAll || clause === WasmCatch.CatchAllRef) {
      clauses.push({
        kind: clause === WasmCatch.CatchAll ? "catch_all" : "catch_all_ref",
        label: reader.integer(),
      });
      continue;
    }
    throw new Error(`${path}: unsupported try_table catch clause ${clause}`);
  }
  return { kind: InstrKind.TryTable, blockArity, clauses };
}

function decodeBrTable(reader: BinaryReader): DecodedInstr {
  const count = reader.integer();
  const labels: number[] = [];
  for (let index = 0; index <= count; index++) labels.push(reader.integer());
  return { kind: InstrKind.BrTable, labels };
}

/** Single-operand numeric opcodes: eqz tests, clz/ctz/popcnt, float unary ops and conversions. */
function isUnaryNumericOpcode(opcode: number): boolean {
  return (
    opcode === WasmOp.I32Eqz ||
    opcode === WasmOp.I64Eqz ||
    (opcode >= WasmOp.I32Clz && opcode <= WasmOp.I32Popcnt) ||
    (opcode >= WasmOp.I64Clz && opcode <= WasmOp.I64Popcnt) ||
    (opcode >= WasmOp.F32Abs && opcode <= WasmOp.F32Sqrt) ||
    (opcode >= WasmOp.F64Abs && opcode <= WasmOp.F64Sqrt) ||
    (opcode >= WasmOp.I32WrapI64 && opcode <= WasmOp.NumericLast)
  );
}

function decodeControlOpcode(
  path: string,
  reader: BinaryReader,
  opcode: number,
  types: readonly FunctionSignature[],
): DecodedInstr | undefined {
  if (opcode === WasmOp.Unreachable) return { kind: InstrKind.Unreachable };
  if (opcode === WasmOp.Nop) return { kind: InstrKind.Other, pops: 0, pushes: 0 };
  if (opcode === WasmOp.Block)
    return { kind: InstrKind.Block, blockArity: readBlockArity(reader, path, types) };
  if (opcode === WasmOp.Loop)
    return { kind: InstrKind.Loop, blockArity: readBlockArity(reader, path, types) };
  if (opcode === WasmOp.If)
    return { kind: InstrKind.If, blockArity: readBlockArity(reader, path, types) };
  if (opcode === WasmOp.Else) return { kind: InstrKind.Else };
  if (opcode === WasmOp.Throw) return { kind: InstrKind.Throw, index: reader.integer() };
  if (opcode === WasmOp.ThrowRef) return { kind: InstrKind.ThrowRef };
  if (opcode === WasmOp.End) return { kind: InstrKind.End };
  if (opcode === WasmOp.Br) return { kind: InstrKind.Br, index: reader.integer() };
  if (opcode === WasmOp.BrIf) return { kind: InstrKind.BrIf, index: reader.integer() };
  if (opcode === WasmOp.BrTable) return decodeBrTable(reader);
  if (opcode === WasmOp.Return) return { kind: InstrKind.Return };
  if (opcode === WasmOp.Call) return { kind: InstrKind.Call, index: reader.integer() };
  if (opcode === WasmOp.CallIndirect) {
    const typeIndex = reader.integer();
    reader.integer();
    return { kind: InstrKind.CallIndirect, index: typeIndex };
  }
  if (opcode === WasmOp.ReturnCall) return { kind: InstrKind.ReturnCall, index: reader.integer() };
  if (opcode === WasmOp.ReturnCallIndirect) {
    const typeIndex = reader.integer();
    reader.integer();
    return { kind: InstrKind.ReturnCallIndirect, index: typeIndex };
  }
  if (opcode === WasmOp.TryTable) return decodeTryTable(path, reader, types);
  return undefined;
}

function decodeValueOpcode(
  path: string,
  reader: BinaryReader,
  opcode: number,
  addressTaken: Set<number>,
): DecodedInstr {
  if (opcode === WasmOp.Drop) return { kind: InstrKind.Drop };
  if (opcode === WasmOp.Select) return { kind: InstrKind.Select };
  if (opcode === WasmOp.SelectTyped) {
    const count = reader.integer();
    for (let index = 0; index < count; index++) readValueType(reader, path);
    return { kind: InstrKind.Select };
  }
  if (opcode === WasmOp.LocalGet) return { kind: InstrKind.LocalGet, index: reader.integer() };
  if (opcode === WasmOp.LocalSet) return { kind: InstrKind.LocalSet, index: reader.integer() };
  if (opcode === WasmOp.LocalTee) return { kind: InstrKind.LocalTee, index: reader.integer() };
  if (opcode === WasmOp.GlobalGet) return { kind: InstrKind.GlobalGet, index: reader.integer() };
  if (opcode === WasmOp.GlobalSet) return { kind: InstrKind.GlobalSet, index: reader.integer() };
  if (opcode === WasmOp.TableGet) {
    reader.integer();
    return { kind: InstrKind.Other, pops: 1, pushes: 1 };
  }
  if (opcode === WasmOp.TableSet)
    throw new Error(`${path}: fork profile forbids mutable table instructions`);
  if (opcode >= WasmOp.LoadFirst && opcode <= WasmOp.LoadLast) {
    skipMemoryArg(reader, path);
    return { kind: InstrKind.MemLoad, pops: 1, pushes: 1 };
  }
  if (opcode >= WasmOp.StoreFirst && opcode <= WasmOp.StoreLast) {
    skipMemoryArg(reader, path);
    return { kind: InstrKind.MemStore, pops: 2, pushes: 0 };
  }
  if (opcode === WasmOp.MemorySize) {
    assert.equal(reader.integer(), 0, `${path}: multi-memory is unsupported`);
    return { kind: InstrKind.Other, pops: 0, pushes: 1 };
  }
  if (opcode === WasmOp.MemoryGrow) {
    assert.equal(reader.integer(), 0, `${path}: multi-memory is unsupported`);
    return { kind: InstrKind.Other, pops: 1, pushes: 1 };
  }
  if (opcode === WasmOp.I32Const) return { kind: InstrKind.I32Const, constValue: reader.signed(5) };
  if (opcode === WasmOp.I64Const) {
    reader.signed(10);
    return { kind: InstrKind.Other, pops: 0, pushes: 1 };
  }
  if (opcode === WasmOp.F32Const) {
    reader.slice(4);
    return { kind: InstrKind.Other, pops: 0, pushes: 1 };
  }
  if (opcode === WasmOp.F64Const) {
    reader.slice(8);
    return { kind: InstrKind.Other, pops: 0, pushes: 1 };
  }
  if (opcode === WasmOp.I32Add) return { kind: InstrKind.I32Add };
  if (opcode === WasmOp.I32Sub) return { kind: InstrKind.I32Sub };
  if (opcode >= WasmOp.NumericFirst && opcode <= WasmOp.NumericLast) {
    return { kind: InstrKind.Other, pops: isUnaryNumericOpcode(opcode) ? 1 : 2, pushes: 1 };
  }
  if (opcode === WasmOp.RefNull) {
    reader.signed(5);
    return { kind: InstrKind.Other, pops: 0, pushes: 1 };
  }
  if (opcode === WasmOp.RefIsNull) return { kind: InstrKind.Other, pops: 1, pushes: 1 };
  if (opcode === WasmOp.RefFunc) {
    addressTaken.add(reader.integer());
    return { kind: InstrKind.Other, pops: 0, pushes: 1 };
  }
  if (opcode === WasmOp.PrefixMisc) return decodePrefixedFc(path, reader);
  if (opcode === WasmOp.PrefixSimd) return decodeSimd(path, reader);
  if (opcode === WasmOp.PrefixAtomic) return decodeAtomic(path, reader);
  throw new Error(`${path}: unsupported Wasm opcode 0x${opcode.toString(16)}`);
}

function decodeOpcode(
  path: string,
  reader: BinaryReader,
  opcode: number,
  types: readonly FunctionSignature[],
  addressTaken: Set<number>,
): DecodedInstr {
  if (legacyEhOpcodes.has(opcode)) {
    throw new Error(
      `${path}: fork profile forbids legacy EH opcodes; compile and link with -wasm-use-legacy-eh=false`,
    );
  }
  return (
    decodeControlOpcode(path, reader, opcode, types) ??
    decodeValueOpcode(path, reader, opcode, addressTaken)
  );
}

export interface DecodedFunction {
  readonly funcIndex: number;
  readonly name: string;
  readonly paramCount: number;
  readonly localCount: number;
  readonly resultCount: number;
  readonly instrs: readonly DecodedInstr[];
}

function decodeFunctionBody(
  path: string,
  funcIndex: number,
  name: string,
  sig: FunctionSignature,
  bodyBytes: Uint8Array,
  types: readonly FunctionSignature[],
  addressTaken: Set<number>,
): DecodedFunction {
  const reader = new BinaryReader(bodyBytes);
  const localGroups = reader.integer();
  let extraLocals = 0;
  for (let group = 0; group < localGroups; group++) {
    extraLocals += reader.integer();
    readValueType(reader, path);
  }
  const instrs: DecodedInstr[] = [];
  let depth = 0;
  for (;;) {
    const instr = decodeOpcode(path, reader, reader.byte(), types, addressTaken);
    instrs.push(instr);
    if (
      instr.kind === InstrKind.Block ||
      instr.kind === InstrKind.Loop ||
      instr.kind === InstrKind.If ||
      instr.kind === InstrKind.TryTable
    ) {
      depth++;
      continue;
    }
    if (instr.kind !== InstrKind.End) continue;
    if (depth === 0) break;
    depth--;
  }
  assert.equal(reader.offset, bodyBytes.length, `${path}: trailing bytes in function ${name}`);
  return {
    funcIndex,
    name,
    paramCount: sig.params.length,
    localCount: sig.params.length + extraLocals,
    resultCount: sig.results.length,
    instrs,
  };
}


export interface ParsedForkModule {
  readonly types: readonly FunctionSignature[];
  readonly funcTypes: readonly number[];
  readonly tagTypes: readonly number[];
  readonly functions: readonly DecodedFunction[];
  readonly forkBeginIndex: number;
  readonly forkRestoreIndex: number;
  readonly stackPointerGlobal: number;
  readonly addressTaken: ReadonlySet<number>;
  readonly exportedFuncs: ReadonlySet<number>;
  readonly startFunc: number | undefined;
}

export function parseForkModule(path: string, bytes: Uint8Array): ParsedForkModule {
  const reader = new BinaryReader(bytes);
  reader.slice(8);
  let types: FunctionSignature[] = [];
  let funcTypes: number[] = [];
  let tagTypes: number[] = [];
  let importedFunctionCount = 0;
  let forkBeginIndex = -1;
  let forkRestoreIndex = -1;
  let stackPointerGlobal = -1;
  let startFunc: number | undefined;
  let codeSectionBytes: Uint8Array | undefined;
  const addressTaken = new Set<number>();
  const exportedFuncs = new Set<number>();
  const exportedGlobals: { index: number; name: string }[] = [];
  const funcNames = new Map<number, string>();
  const globalNames = new Map<number, string>();

  while (reader.offset < bytes.length) {
    const kind = reader.integer();
    const payload = reader.slice(reader.integer());
    const section = new BinaryReader(payload);
    if (kind === WasmSection.Custom) inspectCustomSection(section, funcNames, globalNames);
    else if (kind === WasmSection.Type) types = inspectTypeSection(path, section);
    else if (kind === WasmSection.Import) {
      const parsed = inspectImportSection(path, section, types);
      funcTypes = parsed.funcTypes;
      tagTypes = parsed.tagTypes;
      importedFunctionCount = funcTypes.length;
      forkBeginIndex = parsed.forkBeginIndex;
      forkRestoreIndex = parsed.forkRestoreIndex;
    } else if (kind === WasmSection.Function) inspectFunctionSection(section, funcTypes);
    else if (kind === WasmSection.Global)
      stackPointerGlobal = inspectGlobalSection(path, section, addressTaken);
    else if (kind === WasmSection.Export)
      inspectExportSection(section, exportedFuncs, exportedGlobals);
    else if (kind === WasmSection.Start) startFunc = section.integer();
    else if (kind === WasmSection.Element) inspectElementSection(path, section, addressTaken);
    else if (kind === WasmSection.Code) codeSectionBytes = payload;
    else if (kind === WasmSection.Data) inspectDataSection(path, section, addressTaken);
    else if (kind === WasmSection.Tag) inspectTagSection(path, section, tagTypes);
  }

  assert.ok(forkRestoreIndex >= 0, `${path}: fork guest is missing runtime_proc.fork_restore`);
  assert.ok(tagTypes.length > 0, `${path}: fork guest is missing a Wasm exception tag for SjLj`);
  verifyStackPointerIdentity(path, stackPointerGlobal, globalNames, exportedGlobals);
  assert.ok(codeSectionBytes !== undefined, `${path}: fork guest is missing a code section`);

  const codeReader = new BinaryReader(codeSectionBytes);
  const bodyCount = codeReader.integer();
  const functions: DecodedFunction[] = [];
  for (let bodyIndex = 0; bodyIndex < bodyCount; bodyIndex++) {
    const funcIndex = importedFunctionCount + bodyIndex;
    const sig = types[funcTypes[funcIndex]!];
    assert.ok(sig !== undefined, `${path}: missing function type for func[${funcIndex}]`);
    const name = funcNames.get(funcIndex) ?? `func[${funcIndex}]`;
    const bodyBytes = codeReader.slice(codeReader.integer());
    functions.push(decodeFunctionBody(path, funcIndex, name, sig, bodyBytes, types, addressTaken));
  }
  return {
    types,
    funcTypes,
    tagTypes,
    functions,
    forkBeginIndex,
    forkRestoreIndex,
    stackPointerGlobal,
    addressTaken,
    exportedFuncs,
    startFunc,
  };
}

export interface ModuleModel {
  readonly types: readonly FunctionSignature[];
  readonly funcTypes: readonly number[];
  readonly tagTypes: readonly number[];
  readonly functions: readonly DecodedFunction[];
  readonly forkBeginIndex: number;
  readonly mayThrow: ReadonlySet<number>;
}

function hasThrowingCallee(callees: ReadonlySet<number>, mayThrow: ReadonlySet<number>): boolean {
  for (const callee of callees) {
    if (mayThrow.has(callee)) return true;
  }
  return false;
}

function scanFunctionThrows(fn: DecodedFunction, mayThrow: Set<number>): Set<number> {
  const callees = new Set<number>();
  for (const instr of fn.instrs) {
    if (
      instr.kind === InstrKind.Throw ||
      instr.kind === InstrKind.ThrowRef ||
      instr.kind === InstrKind.CallIndirect ||
      instr.kind === InstrKind.ReturnCallIndirect
    ) {
      mayThrow.add(fn.funcIndex);
      continue;
    }
    if (instr.kind === InstrKind.Call || instr.kind === InstrKind.ReturnCall) {
      callees.add(instr.index!);
    }
  }
  return callees;
}

export function computeMayThrow(functions: readonly DecodedFunction[]): Set<number> {
  const mayThrow = new Set<number>();
  const directCalls = new Map<number, Set<number>>();
  for (const fn of functions) {
    directCalls.set(fn.funcIndex, scanFunctionThrows(fn, mayThrow));
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const [caller, callees] of directCalls) {
      if (mayThrow.has(caller) || !hasThrowingCallee(callees, mayThrow)) continue;
      mayThrow.add(caller);
      changed = true;
    }
  }
  return mayThrow;
}

export interface ControlFrame {
  readonly kind: "func" | ControlKind;
  readonly startIdx: number;
  readonly paramCount: number;
  readonly resultCount: number;
  readonly branchArity: number;
  elseIdx?: number;
  endIdx: number;
  branchTarget: number;
}

interface ResolvedTryClause {
  readonly kind: TryClauseKind;
  readonly tag?: number;
  readonly targetFrame: ControlFrame;
  readonly pushedCount: number;
}

interface TryTableScope {
  readonly startIdx: number;
  readonly endIdx: number;
  readonly clauses: readonly ResolvedTryClause[];
}

export interface ExceptionEdge {
  readonly from: number;
  readonly to: number;
  readonly tryStartIdx: number;
  readonly targetFrame: ControlFrame;
  readonly pushedCount: number;
}

export interface FunctionCfg {
  readonly normalSucc: readonly (readonly number[])[];
  readonly normalPreds: readonly (readonly number[])[];
  readonly allSucc: readonly (readonly number[])[];
  readonly allPreds: readonly (readonly number[])[];
  readonly excEdges: readonly ExceptionEdge[];
  readonly excEdgesFrom: readonly (readonly ExceptionEdge[])[];
  readonly blockFrames: ReadonlyMap<number, ControlFrame>;
  readonly elseFrames: ReadonlyMap<number, ControlFrame>;
  readonly endFrames: ReadonlyMap<number, ControlFrame>;
  readonly branchTargets: ReadonlyMap<number, readonly ControlFrame[]>;
}

function resolveControlLabel(
  path: string,
  fnName: string,
  stack: readonly ControlFrame[],
  depth: number,
): ControlFrame {
  const frame = stack[stack.length - 1 - depth];
  assert.ok(frame !== undefined, `${path}: invalid branch depth ${depth} in ${fnName}`);
  return frame;
}

function frameBranchTarget(frame: ControlFrame, endIdx: number): number {
  if (frame.kind === InstrKind.Loop) return frame.startIdx + 1;
  if (frame.kind === "func") return endIdx;
  return endIdx + 1;
}

function clausePushedCount(
  path: string,
  clause: TryTableClause,
  model: ModuleModel,
): number {
  if (clause.kind === "catch_all") return 0;
  if (clause.kind === "catch_all_ref") return 1;
  const tagTypeIdx = model.tagTypes[clause.tag!];
  assert.ok(tagTypeIdx !== undefined, `${path}: invalid exception tag index ${clause.tag}`);
  const sig = model.types[tagTypeIdx];
  assert.ok(sig !== undefined, `${path}: invalid tag type index ${tagTypeIdx}`);
  return sig.params.length + (clause.kind === "catch_ref" ? 1 : 0);
}

function canInstrThrow(instr: DecodedInstr, mayThrow: ReadonlySet<number>): boolean {
  if (
    instr.kind === InstrKind.Throw ||
    instr.kind === InstrKind.ThrowRef ||
    instr.kind === InstrKind.CallIndirect
  ) {
    return true;
  }
  return instr.kind === InstrKind.Call && mayThrow.has(instr.index!);
}

function recordExceptionEdge(
  from: number,
  tryStartIdx: number,
  clause: ResolvedTryClause,
  excEdges: ExceptionEdge[],
  excEdgesFrom: ExceptionEdge[][],
  addAllEdge: (from: number, to: number) => void,
): void {
  const edge: ExceptionEdge = {
    from,
    to: clause.targetFrame.branchTarget,
    tryStartIdx,
    targetFrame: clause.targetFrame,
    pushedCount: clause.pushedCount,
  };
  excEdges.push(edge);
  excEdgesFrom[from]!.push(edge);
  addAllEdge(from, edge.to);
}

function emitScopeExceptionClauses(
  index: number,
  knownTag: number | undefined,
  scope: TryTableScope,
  interceptedTags: Set<number>,
  excEdges: ExceptionEdge[],
  excEdgesFrom: ExceptionEdge[][],
  addAllEdge: (from: number, to: number) => void,
): boolean {
  for (const clause of scope.clauses) {
    if (clause.kind === "catch_all" || clause.kind === "catch_all_ref") {
      recordExceptionEdge(index, scope.startIdx, clause, excEdges, excEdgesFrom, addAllEdge);
      return true;
    }
    const tag = clause.tag!;
    if (knownTag !== undefined && tag !== knownTag) continue;
    if (interceptedTags.has(tag)) continue;
    interceptedTags.add(tag);
    recordExceptionEdge(index, scope.startIdx, clause, excEdges, excEdgesFrom, addAllEdge);
    if (knownTag !== undefined) return true;
  }
  return false;
}

function emitExceptionEdgesForInstr(
  index: number,
  instr: DecodedInstr,
  activeTryScopes: readonly TryTableScope[],
  excEdges: ExceptionEdge[],
  excEdgesFrom: ExceptionEdge[][],
  addAllEdge: (from: number, to: number) => void,
): void {
  const knownTag = instr.kind === InstrKind.Throw ? instr.index : undefined;
  const interceptedTags = new Set<number>();
  for (let depth = activeTryScopes.length - 1; depth >= 0; depth--) {
    const interceptedAll = emitScopeExceptionClauses(
      index,
      knownTag,
      activeTryScopes[depth]!,
      interceptedTags,
      excEdges,
      excEdgesFrom,
      addAllEdge,
    );
    if (interceptedAll) return;
  }
}

function connectNormalInstruction(
  index: number,
  last: number,
  instr: DecodedInstr,
  blockFrames: ReadonlyMap<number, ControlFrame>,
  elseFrames: ReadonlyMap<number, ControlFrame>,
  branchTargets: ReadonlyMap<number, readonly ControlFrame[]>,
  addNormal: (from: number, to: number) => void,
): void {
  if (
    instr.kind === InstrKind.Unreachable ||
    instr.kind === InstrKind.Return ||
    instr.kind === InstrKind.ReturnCall ||
    instr.kind === InstrKind.ReturnCallIndirect ||
    instr.kind === InstrKind.Throw ||
    instr.kind === InstrKind.ThrowRef
  ) {
    return;
  }
  if (instr.kind === InstrKind.Br || instr.kind === InstrKind.BrTable) {
    for (const frame of branchTargets.get(index)!) addNormal(index, frame.branchTarget);
    return;
  }
  if (instr.kind === InstrKind.BrIf) {
    addNormal(index, index + 1);
    addNormal(index, branchTargets.get(index)![0]!.branchTarget);
    return;
  }
  if (instr.kind === InstrKind.If) {
    const frame = blockFrames.get(index)!;
    addNormal(index, index + 1);
    addNormal(index, frame.elseIdx !== undefined ? frame.elseIdx + 1 : frame.endIdx + 1);
    return;
  }
  if (instr.kind === InstrKind.Else) {
    addNormal(index, elseFrames.get(index)!.endIdx + 1);
    return;
  }
  if (instr.kind === InstrKind.End) {
    if (index < last) addNormal(index, index + 1);
    return;
  }
  addNormal(index, index + 1);
}

function openControlFrame(
  path: string,
  name: string,
  index: number,
  instr: DecodedInstr,
  model: ModuleModel,
  stack: ControlFrame[],
  tryStack: TryTableScope[],
  blockFrames: Map<number, ControlFrame>,
): void {
  const kind = instr.kind as ControlKind;
  const arity = instr.blockArity!;
  const frame: ControlFrame = {
    kind,
    startIdx: index,
    paramCount: arity.params,
    resultCount: arity.results,
    branchArity: kind === InstrKind.Loop ? arity.params : arity.results,
    endIdx: -1,
    branchTarget: -1,
  };
  if (kind === InstrKind.TryTable && instr.clauses) {
    const clauses = instr.clauses.map((clause) => ({
      kind: clause.kind,
      tag: clause.tag,
      targetFrame: resolveControlLabel(path, name, stack, clause.label),
      pushedCount: clausePushedCount(path, clause, model),
    }));
    tryStack.push({ startIdx: index, endIdx: -1, clauses });
  }
  stack.push(frame);
  blockFrames.set(index, frame);
}

export function buildFunctionCfg(path: string, fn: DecodedFunction, model: ModuleModel): FunctionCfg {
  const { instrs, name } = fn;
  const last = instrs.length - 1;
  const root: ControlFrame = {
    kind: "func",
    startIdx: -1,
    paramCount: fn.paramCount,
    resultCount: fn.resultCount,
    branchArity: fn.resultCount,
    endIdx: last,
    branchTarget: last,
  };
  const stack: ControlFrame[] = [root];
  const tryStack: TryTableScope[] = [];
  const activeTriesPerInstr: (readonly TryTableScope[])[] = new Array(instrs.length);
  const blockFrames = new Map<number, ControlFrame>();
  const elseFrames = new Map<number, ControlFrame>();
  const endFrames = new Map<number, ControlFrame>();
  const branchTargets = new Map<number, ControlFrame[]>();

  for (let index = 0; index < instrs.length; index++) {
    const instr = instrs[index]!;
    activeTriesPerInstr[index] = tryStack.slice();
    if (
      instr.kind === InstrKind.Block ||
      instr.kind === InstrKind.Loop ||
      instr.kind === InstrKind.If ||
      instr.kind === InstrKind.TryTable
    ) {
      openControlFrame(path, name, index, instr, model, stack, tryStack, blockFrames);
      continue;
    }
    if (instr.kind === InstrKind.Else) {
      const top = stack[stack.length - 1];
      assert.ok(top && top.kind === InstrKind.If, `${path}: unmatched else in ${name}`);
      top.elseIdx = index;
      elseFrames.set(index, top);
      continue;
    }
    if (instr.kind === InstrKind.End) {
      const frame = stack.pop();
      assert.ok(frame !== undefined, `${path}: unmatched end in ${name}`);
      frame.endIdx = index;
      frame.branchTarget = frameBranchTarget(frame, index);
      endFrames.set(index, frame);
      if (frame.kind === InstrKind.TryTable) tryStack.pop();
      continue;
    }
    if (instr.kind === InstrKind.Br || instr.kind === InstrKind.BrIf) {
      branchTargets.set(index, [resolveControlLabel(path, name, stack, instr.index!)]);
      continue;
    }
    if (instr.kind === InstrKind.BrTable && instr.labels) {
      branchTargets.set(
        index,
        instr.labels.map((label) => resolveControlLabel(path, name, stack, label)),
      );
    }
  }
  assert.equal(stack.length, 0, `${path}: unclosed block in ${name}`);

  const normalSucc: number[][] = Array.from({ length: instrs.length }, () => []);
  const normalPreds: number[][] = Array.from({ length: instrs.length }, () => []);
  const allSucc: number[][] = Array.from({ length: instrs.length }, () => []);
  const allPreds: number[][] = Array.from({ length: instrs.length }, () => []);
  const excEdges: ExceptionEdge[] = [];
  const excEdgesFrom: ExceptionEdge[][] = Array.from({ length: instrs.length }, () => []);

  const addAllEdge = (from: number, to: number) => {
    if (allSucc[from]!.includes(to)) return;
    allSucc[from]!.push(to);
    allPreds[to]!.push(from);
  };
  const addNormal = (from: number, to: number) => {
    if (!normalSucc[from]!.includes(to)) {
      normalSucc[from]!.push(to);
      normalPreds[to]!.push(from);
    }
    addAllEdge(from, to);
  };

  for (let index = 0; index < instrs.length; index++) {
    const instr = instrs[index]!;
    connectNormalInstruction(index, last, instr, blockFrames, elseFrames, branchTargets, addNormal);
    const activeTries = activeTriesPerInstr[index]!;
    if (activeTries.length > 0 && canInstrThrow(instr, model.mayThrow)) {
      emitExceptionEdgesForInstr(index, instr, activeTries, excEdges, excEdgesFrom, addAllEdge);
    }
  }
  return {
    normalSucc,
    normalPreds,
    allSucc,
    allPreds,
    excEdges,
    excEdgesFrom,
    blockFrames,
    elseFrames,
    endFrames,
    branchTargets,
  };
}

export function reachableNodes(
  graph: readonly (readonly number[])[],
  seeds: readonly number[],
  stopAt?: ReadonlySet<number>,
): Set<number> {
  const visited = new Set<number>();
  const queue: number[] = [];
  for (const seed of seeds) {
    if (visited.has(seed)) continue;
    visited.add(seed);
    queue.push(seed);
  }
  for (let head = 0; head < queue.length; head++) {
    const current = queue[head]!;
    if (stopAt?.has(current)) continue;
    for (const next of graph[current]!) {
      if (visited.has(next)) continue;
      visited.add(next);
      queue.push(next);
    }
  }
  return visited;
}
