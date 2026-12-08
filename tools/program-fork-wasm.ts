// Layer 3 fail-closed Wasm binary verifier for Waffle's opt-in C fork-to-exec profile.
import assert from "node:assert/strict";

export interface FunctionSignature {
  readonly params: readonly number[];
  readonly results: readonly number[];
}

export const forkImportSignatures: ReadonlyMap<string, FunctionSignature> = new Map([
  ["fork_begin", { params: [], results: [0x7f] }],
  ["fork_exit", { params: [0x7f], results: [0x7f] }],
  ["fork_restore", { params: [], results: [0x7f] }],
]);
export const forkProfileImports = ["fork_begin", "fork_restore", "fork_exit"] as const;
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

function readValueType(reader: BinaryReader, path: string): number {
  const value = reader.byte();
  if (
    value === 0x7f ||
    value === 0x7e ||
    value === 0x7d ||
    value === 0x7c ||
    value === 0x7b ||
    value === 0x69 ||
    value === 0x70 ||
    value === 0x6f
  ) {
    return value;
  }
  throw new Error(`${path}: unsupported Wasm value type 0x${value.toString(16)}`);
}

export interface BlockArity {
  readonly params: number;
  readonly results: number;
}

function readBlockArity(
  reader: BinaryReader,
  path: string,
  types: readonly FunctionSignature[],
): BlockArity {
  const type = reader.signed(5);
  if (type === -64) return { params: 0, results: 0 };
  if ([-1, -2, -3, -4, -5, -16, -17, -23].includes(type)) return { params: 0, results: 1 };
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
    if (opcode === 0x0b) return;
    if (opcode === 0x41 || opcode === 0xd0) {
      reader.signed(5);
      continue;
    }
    if (opcode === 0x42) {
      reader.signed(10);
      continue;
    }
    if (opcode === 0x43) {
      reader.slice(4);
      continue;
    }
    if (opcode === 0x44) {
      reader.slice(8);
      continue;
    }
    if (opcode === 0x23) {
      reader.integer();
      continue;
    }
    if (opcode === 0xd2) {
      addressTaken.add(reader.integer());
      continue;
    }
    if (opcode === 0xfd) {
      const sub = reader.integer();
      assert.equal(sub, 0x0c, `${path}: unsupported SIMD constant-expression opcode 0xfd:${sub}`);
      reader.slice(16);
      continue;
    }
    if (
      opcode === 0x6a ||
      opcode === 0x6b ||
      opcode === 0x6c ||
      opcode === 0x7c ||
      opcode === 0x7d ||
      opcode === 0x7e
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
    assert.equal(section.byte(), 0x60, `${path}: unsupported non-function type entry`);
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
    const expectedFork = mod === "runtime_proc" ? forkImportSignatures.get(name) : undefined;
    if (expectedFork) {
      assert.equal(kind, 0, `${path}: runtime_proc.${name} must be a function import`);
      assert.ok(!seenFork.has(name), `${path}: duplicate runtime_proc.${name} import`);
      const typeIndex = section.integer();
      assert.ok(
        signatureMatches(types[typeIndex], expectedFork),
        `${path}: invalid runtime_proc.${name} signature`,
      );
      if (name === "fork_begin") forkBeginIndex = funcTypes.length;
      if (name === "fork_restore") forkRestoreIndex = funcTypes.length;
      funcTypes.push(typeIndex);
      seenFork.add(name);
      continue;
    }
    if (kind === 0) {
      funcTypes.push(section.integer());
      continue;
    }
    if (kind === 1) throw new Error(`${path}: fork profile forbids imported table ${mod}.${name}`);
    if (kind === 2) {
      skipLimits(section, path, true);
      continue;
    }
    if (kind === 3) throw new Error(`${path}: fork profile forbids imported global ${mod}.${name}`);
    if (kind === 4) {
      assert.equal(section.byte(), 0, `${path}: unsupported tag attribute`);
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
    assert.ok(mutable === 0 || mutable === 1, `${path}: invalid global mutability ${mutable}`);
    skipConstExpr(section, path, addressTaken);
    if (mutable === 0) continue;
    assert.equal(
      mutableIndex,
      -1,
      `${path}: fork profile allows only __stack_pointer as a mutable global (found second mutable global ${index})`,
    );
    assert.equal(
      valueType,
      0x7f,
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
    assert.ok(flags <= 7, `${path}: unsupported element segment flags ${flags}`);
    assert.notEqual(flags & 3, 1, `${path}: fork profile forbids passive element segments`);
    if (flags === 0) {
      skipConstExpr(section, path, addressTaken);
      skipFuncIdxVec(section, addressTaken);
      continue;
    }
    if (flags === 2) {
      section.integer();
      skipConstExpr(section, path, addressTaken);
      assert.equal(section.byte(), 0, `${path}: unsupported element kind`);
      skipFuncIdxVec(section, addressTaken);
      continue;
    }
    if (flags === 3) {
      assert.equal(section.byte(), 0, `${path}: unsupported element kind`);
      skipFuncIdxVec(section, addressTaken);
      continue;
    }
    if (flags === 4) {
      skipConstExpr(section, path, addressTaken);
      skipConstExprVec(path, section, addressTaken);
      continue;
    }
    if (flags === 6) {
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
    assert.notEqual(flags, 1, `${path}: fork profile forbids passive data segments`);
    assert.ok(flags === 0 || flags === 2, `${path}: unsupported data segment flags ${flags}`);
    if (flags === 2) section.integer();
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
    if (kind === 0) exportedFuncs.add(target);
    else if (kind === 3) exportedGlobals.push({ index: target, name });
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
    if (kind === 1) inspectNameSubsection(payload, funcNames);
    else if (kind === 7) inspectNameSubsection(payload, globalNames);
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

export type DecodedInstrKind =
  | "block"
  | "loop"
  | "if"
  | "else"
  | "end"
  | "try_table"
  | "br"
  | "br_if"
  | "br_table"
  | "return"
  | "unreachable"
  | "throw"
  | "throw_ref"
  | "call"
  | "return_call"
  | "call_indirect"
  | "return_call_indirect"
  | "local_get"
  | "local_set"
  | "local_tee"
  | "global_get"
  | "global_set"
  | "i32_const"
  | "i32_add"
  | "i32_sub"
  | "select"
  | "drop"
  | "mem_load"
  | "mem_store"
  | "mem_copy"
  | "other";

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
  if (sub <= 7) return { kind: "other", pops: 1, pushes: 1 };
  if (sub === 8 || sub === 9 || sub === 13) {
    throw new Error(`${path}: fork profile forbids passive segment instruction 0xfc:${sub}`);
  }
  if (sub === 10) {
    assert.equal(reader.integer(), 0, `${path}: multi-memory is unsupported`);
    assert.equal(reader.integer(), 0, `${path}: multi-memory is unsupported`);
    return { kind: "mem_copy", pops: 3, pushes: 0 };
  }
  if (sub === 11) {
    assert.equal(reader.integer(), 0, `${path}: multi-memory is unsupported`);
    return { kind: "mem_store", pops: 3, pushes: 0 };
  }
  if (sub === 12 || sub === 14 || sub === 15 || sub === 17) {
    throw new Error(`${path}: fork profile forbids mutable table instructions`);
  }
  if (sub === 16) {
    reader.integer();
    return { kind: "other", pops: 0, pushes: 1 };
  }
  throw new Error(`${path}: unsupported Wasm opcode 0xfc:${sub}`);
}

function decodeSimd(path: string, reader: BinaryReader): DecodedInstr {
  const sub = reader.integer();
  if (simdMemoryOpcodes.has(sub)) {
    skipMemoryArg(reader, path);
    const hasLane = sub >= 0x54 && sub <= 0x5b;
    if (hasLane) reader.byte();
    if (simdLoadOpcodes.has(sub)) return { kind: "mem_load", pops: hasLane ? 2 : 1, pushes: 1 };
    return { kind: "mem_store", pops: 2, pushes: 0 };
  }
  if (sub === 0x0c) {
    reader.slice(16);
    return { kind: "other", pops: 0, pushes: 1 };
  }
  if (sub === 0x0d) {
    reader.slice(16);
    return { kind: "other", pops: 2, pushes: 1 };
  }
  if (simdLaneOpcodes.has(sub)) {
    reader.byte();
    return { kind: "other", pops: sub <= 0x1a ? 1 : 2, pushes: 1 };
  }
  if (simdNoImmediateRanges.some(([start, end]) => sub >= start && sub <= end)) {
    if (sub === 0x52) return { kind: "other", pops: 3, pushes: 1 };
    return { kind: "other", pops: simdUnaryOpcodes.has(sub) ? 1 : 2, pushes: 1 };
  }
  throw new Error(`${path}: unsupported SIMD opcode 0xfd:${sub}`);
}

function decodeAtomic(path: string, reader: BinaryReader): DecodedInstr {
  const sub = reader.integer();
  if (sub === 3) {
    assert.equal(reader.byte(), 0, `${path}: invalid atomic.fence flags`);
    return { kind: "other", pops: 0, pushes: 0 };
  }
  if (sub === 0) {
    skipMemoryArg(reader, path);
    return { kind: "other", pops: 2, pushes: 1 };
  }
  if (sub === 1 || sub === 2) {
    skipMemoryArg(reader, path);
    return { kind: "mem_load", pops: 3, pushes: 1 };
  }
  if (sub >= 0x10 && sub <= 0x16) {
    skipMemoryArg(reader, path);
    return { kind: "mem_load", pops: 1, pushes: 1 };
  }
  if (sub >= 0x17 && sub <= 0x1d) {
    skipMemoryArg(reader, path);
    return { kind: "mem_store", pops: 2, pushes: 0 };
  }
  if (sub >= 0x1e && sub <= 0x4e) {
    skipMemoryArg(reader, path);
    return { kind: "mem_load", pops: sub >= 0x48 ? 3 : 2, pushes: 1 };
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
    if (clause === 0 || clause === 1) {
      const tag = reader.integer();
      const label = reader.integer();
      clauses.push({ kind: clause === 0 ? "catch" : "catch_ref", tag, label });
      continue;
    }
    if (clause === 2 || clause === 3) {
      clauses.push({ kind: clause === 2 ? "catch_all" : "catch_all_ref", label: reader.integer() });
      continue;
    }
    throw new Error(`${path}: unsupported try_table catch clause ${clause}`);
  }
  return { kind: "try_table", blockArity, clauses };
}

function decodeBrTable(reader: BinaryReader): DecodedInstr {
  const count = reader.integer();
  const labels: number[] = [];
  for (let index = 0; index <= count; index++) labels.push(reader.integer());
  return { kind: "br_table", labels };
}

function isUnaryNumericOpcode(opcode: number): boolean {
  return (
    opcode === 0x45 ||
    opcode === 0x50 ||
    (opcode >= 0x67 && opcode <= 0x69) ||
    (opcode >= 0x79 && opcode <= 0x7b) ||
    (opcode >= 0x8b && opcode <= 0x91) ||
    (opcode >= 0x99 && opcode <= 0x9f) ||
    (opcode >= 0xa7 && opcode <= 0xc4)
  );
}

function decodeControlOpcode(
  path: string,
  reader: BinaryReader,
  opcode: number,
  types: readonly FunctionSignature[],
): DecodedInstr | undefined {
  if (opcode === 0x00) return { kind: "unreachable" };
  if (opcode === 0x01) return { kind: "other", pops: 0, pushes: 0 };
  if (opcode === 0x02) return { kind: "block", blockArity: readBlockArity(reader, path, types) };
  if (opcode === 0x03) return { kind: "loop", blockArity: readBlockArity(reader, path, types) };
  if (opcode === 0x04) return { kind: "if", blockArity: readBlockArity(reader, path, types) };
  if (opcode === 0x05) return { kind: "else" };
  if (opcode === 0x08) return { kind: "throw", index: reader.integer() };
  if (opcode === 0x0a) return { kind: "throw_ref" };
  if (opcode === 0x0b) return { kind: "end" };
  if (opcode === 0x0c) return { kind: "br", index: reader.integer() };
  if (opcode === 0x0d) return { kind: "br_if", index: reader.integer() };
  if (opcode === 0x0e) return decodeBrTable(reader);
  if (opcode === 0x0f) return { kind: "return" };
  if (opcode === 0x10) return { kind: "call", index: reader.integer() };
  if (opcode === 0x11) {
    const typeIndex = reader.integer();
    reader.integer();
    return { kind: "call_indirect", index: typeIndex };
  }
  if (opcode === 0x12) return { kind: "return_call", index: reader.integer() };
  if (opcode === 0x13) {
    const typeIndex = reader.integer();
    reader.integer();
    return { kind: "return_call_indirect", index: typeIndex };
  }
  if (opcode === 0x1f) return decodeTryTable(path, reader, types);
  return undefined;
}

function decodeValueOpcode(
  path: string,
  reader: BinaryReader,
  opcode: number,
  addressTaken: Set<number>,
): DecodedInstr {
  if (opcode === 0x1a) return { kind: "drop" };
  if (opcode === 0x1b) return { kind: "select" };
  if (opcode === 0x1c) {
    const count = reader.integer();
    for (let index = 0; index < count; index++) readValueType(reader, path);
    return { kind: "select" };
  }
  if (opcode === 0x20) return { kind: "local_get", index: reader.integer() };
  if (opcode === 0x21) return { kind: "local_set", index: reader.integer() };
  if (opcode === 0x22) return { kind: "local_tee", index: reader.integer() };
  if (opcode === 0x23) return { kind: "global_get", index: reader.integer() };
  if (opcode === 0x24) return { kind: "global_set", index: reader.integer() };
  if (opcode === 0x25) {
    reader.integer();
    return { kind: "other", pops: 1, pushes: 1 };
  }
  if (opcode === 0x26) throw new Error(`${path}: fork profile forbids mutable table instructions`);
  if (opcode >= 0x28 && opcode <= 0x35) {
    skipMemoryArg(reader, path);
    return { kind: "mem_load", pops: 1, pushes: 1 };
  }
  if (opcode >= 0x36 && opcode <= 0x3e) {
    skipMemoryArg(reader, path);
    return { kind: "mem_store", pops: 2, pushes: 0 };
  }
  if (opcode === 0x3f) {
    assert.equal(reader.integer(), 0, `${path}: multi-memory is unsupported`);
    return { kind: "other", pops: 0, pushes: 1 };
  }
  if (opcode === 0x40) {
    assert.equal(reader.integer(), 0, `${path}: multi-memory is unsupported`);
    return { kind: "other", pops: 1, pushes: 1 };
  }
  if (opcode === 0x41) return { kind: "i32_const", constValue: reader.signed(5) };
  if (opcode === 0x42) {
    reader.signed(10);
    return { kind: "other", pops: 0, pushes: 1 };
  }
  if (opcode === 0x43) {
    reader.slice(4);
    return { kind: "other", pops: 0, pushes: 1 };
  }
  if (opcode === 0x44) {
    reader.slice(8);
    return { kind: "other", pops: 0, pushes: 1 };
  }
  if (opcode === 0x6a) return { kind: "i32_add" };
  if (opcode === 0x6b) return { kind: "i32_sub" };
  if (opcode >= 0x45 && opcode <= 0xc4) {
    return { kind: "other", pops: isUnaryNumericOpcode(opcode) ? 1 : 2, pushes: 1 };
  }
  if (opcode === 0xd0) {
    reader.signed(5);
    return { kind: "other", pops: 0, pushes: 1 };
  }
  if (opcode === 0xd1) return { kind: "other", pops: 1, pushes: 1 };
  if (opcode === 0xd2) {
    addressTaken.add(reader.integer());
    return { kind: "other", pops: 0, pushes: 1 };
  }
  if (opcode === 0xfc) return decodePrefixedFc(path, reader);
  if (opcode === 0xfd) return decodeSimd(path, reader);
  if (opcode === 0xfe) return decodeAtomic(path, reader);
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
      instr.kind === "block" ||
      instr.kind === "loop" ||
      instr.kind === "if" ||
      instr.kind === "try_table"
    ) {
      depth++;
      continue;
    }
    if (instr.kind !== "end") continue;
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
    if (kind === 0) inspectCustomSection(section, funcNames, globalNames);
    else if (kind === 1) types = inspectTypeSection(path, section);
    else if (kind === 2) {
      const parsed = inspectImportSection(path, section, types);
      funcTypes = parsed.funcTypes;
      tagTypes = parsed.tagTypes;
      importedFunctionCount = funcTypes.length;
      forkBeginIndex = parsed.forkBeginIndex;
      forkRestoreIndex = parsed.forkRestoreIndex;
    } else if (kind === 3) inspectFunctionSection(section, funcTypes);
    else if (kind === 6) stackPointerGlobal = inspectGlobalSection(path, section, addressTaken);
    else if (kind === 7) inspectExportSection(section, exportedFuncs, exportedGlobals);
    else if (kind === 8) startFunc = section.integer();
    else if (kind === 9) inspectElementSection(path, section, addressTaken);
    else if (kind === 10) codeSectionBytes = payload;
    else if (kind === 11) inspectDataSection(path, section, addressTaken);
    else if (kind === 13) inspectTagSection(path, section, tagTypes);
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
      instr.kind === "throw" ||
      instr.kind === "throw_ref" ||
      instr.kind === "call_indirect" ||
      instr.kind === "return_call_indirect"
    ) {
      mayThrow.add(fn.funcIndex);
      continue;
    }
    if (instr.kind === "call" || instr.kind === "return_call") {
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
  readonly kind: "func" | "block" | "loop" | "if" | "try_table";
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
  if (frame.kind === "loop") return frame.startIdx + 1;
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
  if (instr.kind === "throw" || instr.kind === "throw_ref" || instr.kind === "call_indirect") {
    return true;
  }
  return instr.kind === "call" && mayThrow.has(instr.index!);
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
  const knownTag = instr.kind === "throw" ? instr.index : undefined;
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
    instr.kind === "unreachable" ||
    instr.kind === "return" ||
    instr.kind === "return_call" ||
    instr.kind === "return_call_indirect" ||
    instr.kind === "throw" ||
    instr.kind === "throw_ref"
  ) {
    return;
  }
  if (instr.kind === "br" || instr.kind === "br_table") {
    for (const frame of branchTargets.get(index)!) addNormal(index, frame.branchTarget);
    return;
  }
  if (instr.kind === "br_if") {
    addNormal(index, index + 1);
    addNormal(index, branchTargets.get(index)![0]!.branchTarget);
    return;
  }
  if (instr.kind === "if") {
    const frame = blockFrames.get(index)!;
    addNormal(index, index + 1);
    addNormal(index, frame.elseIdx !== undefined ? frame.elseIdx + 1 : frame.endIdx + 1);
    return;
  }
  if (instr.kind === "else") {
    addNormal(index, elseFrames.get(index)!.endIdx + 1);
    return;
  }
  if (instr.kind === "end") {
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
  const kind = instr.kind as "block" | "loop" | "if" | "try_table";
  const arity = instr.blockArity!;
  const frame: ControlFrame = {
    kind,
    startIdx: index,
    paramCount: arity.params,
    resultCount: arity.results,
    branchArity: kind === "loop" ? arity.params : arity.results,
    endIdx: -1,
    branchTarget: -1,
  };
  if (kind === "try_table" && instr.clauses) {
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
      instr.kind === "block" ||
      instr.kind === "loop" ||
      instr.kind === "if" ||
      instr.kind === "try_table"
    ) {
      openControlFrame(path, name, index, instr, model, stack, tryStack, blockFrames);
      continue;
    }
    if (instr.kind === "else") {
      const top = stack[stack.length - 1];
      assert.ok(top && top.kind === "if", `${path}: unmatched else in ${name}`);
      top.elseIdx = index;
      elseFrames.set(index, top);
      continue;
    }
    if (instr.kind === "end") {
      const frame = stack.pop();
      assert.ok(frame !== undefined, `${path}: unmatched end in ${name}`);
      frame.endIdx = index;
      frame.branchTarget = frameBranchTarget(frame, index);
      endFrames.set(index, frame);
      if (frame.kind === "try_table") tryStack.pop();
      continue;
    }
    if (instr.kind === "br" || instr.kind === "br_if") {
      branchTargets.set(index, [resolveControlLabel(path, name, stack, instr.index!)]);
      continue;
    }
    if (instr.kind === "br_table" && instr.labels) {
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
