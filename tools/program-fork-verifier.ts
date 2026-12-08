// Layer 3 fail-closed Wasm binary verifier for Waffle's opt-in C fork-to-exec profile.
import assert from "node:assert/strict";

export type ForkProfileVerification = "required" | "none";

const forkProfileImports = ["fork_begin", "fork_restore", "fork_exit"] as const;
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

function skipValueType(reader: BinaryReader, path: string): number {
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

function skipBlockType(reader: BinaryReader, path: string): void {
  const type = reader.signed(5);
  if (type >= 0 || [-64, -1, -2, -3, -4, -5, -16, -17, -23].includes(type)) return;
  throw new Error(`${path}: unsupported Wasm block type ${type}`);
}

function skipMemoryArg(reader: BinaryReader, path: string): void {
  const align = reader.integer();
  assert.ok(align < 64, `${path}: multi-memory or unknown memory argument flags`);
  reader.integer();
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

function inspectGlobalSection(
  path: string,
  section: BinaryReader,
  addressTaken: Set<number>,
): number {
  const count = section.integer();
  let mutableIndex = -1;
  for (let index = 0; index < count; index++) {
    const valueType = skipValueType(section, path);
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
      skipValueType(section, path);
      skipConstExprVec(path, section, addressTaken);
      continue;
    }
    skipValueType(section, path);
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

type DecodedInstrKind =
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
  | "call"
  | "return_call"
  | "call_indirect"
  | "return_call_indirect"
  | "local_get"
  | "local_write"
  | "global_set"
  | "mem_load"
  | "other";

interface DecodedInstr {
  readonly kind: DecodedInstrKind;
  readonly index?: number;
  readonly labels?: readonly number[];
}

function decodePrefixedFc(path: string, reader: BinaryReader): DecodedInstr {
  const sub = reader.integer();
  if (sub <= 7) return { kind: "other" };
  if (sub === 8 || sub === 9 || sub === 13) {
    throw new Error(`${path}: fork profile forbids passive segment instruction 0xfc:${sub}`);
  }
  if (sub === 10) {
    assert.equal(reader.integer(), 0, `${path}: multi-memory is unsupported`);
    assert.equal(reader.integer(), 0, `${path}: multi-memory is unsupported`);
    return { kind: "mem_load" };
  }
  if (sub === 11) {
    assert.equal(reader.integer(), 0, `${path}: multi-memory is unsupported`);
    return { kind: "other" };
  }
  if (sub === 12 || sub === 14 || sub === 15 || sub === 17) {
    throw new Error(`${path}: fork profile forbids mutable table instructions`);
  }
  if (sub === 16) {
    reader.integer();
    return { kind: "other" };
  }
  throw new Error(`${path}: unsupported Wasm opcode 0xfc:${sub}`);
}

function decodeSimd(path: string, reader: BinaryReader): DecodedInstr {
  const sub = reader.integer();
  if (simdMemoryOpcodes.has(sub)) {
    skipMemoryArg(reader, path);
    if (sub >= 0x54 && sub <= 0x5b) reader.byte();
    return { kind: simdLoadOpcodes.has(sub) ? "mem_load" : "other" };
  }
  if (sub === 0x0c || sub === 0x0d) {
    reader.slice(16);
    return { kind: "other" };
  }
  if (simdLaneOpcodes.has(sub)) {
    reader.byte();
    return { kind: "other" };
  }
  if (simdNoImmediateRanges.some(([start, end]) => sub >= start && sub <= end)) {
    return { kind: "other" };
  }
  throw new Error(`${path}: unsupported SIMD opcode 0xfd:${sub}`);
}

function decodeAtomic(path: string, reader: BinaryReader): DecodedInstr {
  const sub = reader.integer();
  if (sub === 3) {
    assert.equal(reader.byte(), 0, `${path}: invalid atomic.fence flags`);
    return { kind: "other" };
  }
  if (sub === 0 || sub === 1 || sub === 2 || (sub >= 0x10 && sub <= 0x4e)) {
    skipMemoryArg(reader, path);
    const isLoad = (sub >= 0x10 && sub <= 0x16) || (sub >= 0x1e && sub <= 0x4e);
    return { kind: isLoad ? "mem_load" : "other" };
  }
  throw new Error(`${path}: unsupported atomic opcode 0xfe:${sub}`);
}

function decodeTryTable(path: string, reader: BinaryReader): DecodedInstr {
  skipBlockType(reader, path);
  const count = reader.integer();
  const labels: number[] = [];
  for (let index = 0; index < count; index++) {
    const clause = reader.byte();
    if (clause === 0 || clause === 1) {
      reader.integer();
      labels.push(reader.integer());
      continue;
    }
    if (clause === 2 || clause === 3) {
      labels.push(reader.integer());
      continue;
    }
    throw new Error(`${path}: unsupported try_table catch clause ${clause}`);
  }
  return { kind: "try_table", labels };
}

function decodeBrTable(reader: BinaryReader): DecodedInstr {
  const count = reader.integer();
  const labels: number[] = [];
  for (let index = 0; index <= count; index++) labels.push(reader.integer());
  return { kind: "br_table", labels };
}

function decodeControlOpcode(
  path: string,
  reader: BinaryReader,
  opcode: number,
): DecodedInstr | undefined {
  if (opcode === 0x00) return { kind: "unreachable" };
  if (opcode === 0x01) return { kind: "other" };
  if (opcode === 0x02) {
    skipBlockType(reader, path);
    return { kind: "block" };
  }
  if (opcode === 0x03) {
    skipBlockType(reader, path);
    return { kind: "loop" };
  }
  if (opcode === 0x04) {
    skipBlockType(reader, path);
    return { kind: "if" };
  }
  if (opcode === 0x05) return { kind: "else" };
  if (opcode === 0x08) {
    reader.integer();
    return { kind: "throw" };
  }
  if (opcode === 0x0a) return { kind: "throw" };
  if (opcode === 0x0b) return { kind: "end" };
  if (opcode === 0x0c) return { kind: "br", index: reader.integer() };
  if (opcode === 0x0d) return { kind: "br_if", index: reader.integer() };
  if (opcode === 0x0e) return decodeBrTable(reader);
  if (opcode === 0x0f) return { kind: "return" };
  if (opcode === 0x10) return { kind: "call", index: reader.integer() };
  if (opcode === 0x11) {
    reader.integer();
    reader.integer();
    return { kind: "call_indirect" };
  }
  if (opcode === 0x12) return { kind: "return_call", index: reader.integer() };
  if (opcode === 0x13) {
    reader.integer();
    reader.integer();
    return { kind: "return_call_indirect" };
  }
  if (opcode === 0x1f) return decodeTryTable(path, reader);
  return undefined;
}

function decodeValueOpcode(
  path: string,
  reader: BinaryReader,
  opcode: number,
  addressTaken: Set<number>,
): DecodedInstr {
  if (opcode === 0x1a || opcode === 0x1b || opcode === 0xd1) return { kind: "other" };
  if (opcode === 0x1c) {
    const count = reader.integer();
    for (let index = 0; index < count; index++) skipValueType(reader, path);
    return { kind: "other" };
  }
  if (opcode === 0x20) return { kind: "local_get", index: reader.integer() };
  if (opcode === 0x21 || opcode === 0x22) return { kind: "local_write", index: reader.integer() };
  if (opcode === 0x23 || opcode === 0x25) {
    reader.integer();
    return { kind: "other" };
  }
  if (opcode === 0x24) return { kind: "global_set", index: reader.integer() };
  if (opcode === 0x26) throw new Error(`${path}: fork profile forbids mutable table instructions`);
  if (opcode >= 0x28 && opcode <= 0x35) {
    skipMemoryArg(reader, path);
    return { kind: "mem_load" };
  }
  if (opcode >= 0x36 && opcode <= 0x3e) {
    skipMemoryArg(reader, path);
    return { kind: "other" };
  }
  if (opcode === 0x3f || opcode === 0x40) {
    assert.equal(reader.integer(), 0, `${path}: multi-memory is unsupported`);
    return { kind: "other" };
  }
  if (opcode === 0x41 || opcode === 0xd0) {
    reader.signed(5);
    return { kind: "other" };
  }
  if (opcode === 0x42) {
    reader.signed(10);
    return { kind: "other" };
  }
  if (opcode === 0x43) {
    reader.slice(4);
    return { kind: "other" };
  }
  if (opcode === 0x44) {
    reader.slice(8);
    return { kind: "other" };
  }
  if (opcode >= 0x45 && opcode <= 0xc4) return { kind: "other" };
  if (opcode === 0xd2) {
    addressTaken.add(reader.integer());
    return { kind: "other" };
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
  addressTaken: Set<number>,
): DecodedInstr {
  if (legacyEhOpcodes.has(opcode)) {
    throw new Error(
      `${path}: fork profile forbids legacy EH opcodes; compile and link with -wasm-use-legacy-eh=false`,
    );
  }
  return decodeControlOpcode(path, reader, opcode) ?? decodeValueOpcode(path, reader, opcode, addressTaken);
}

interface DecodedFunction {
  readonly funcIndex: number;
  readonly name: string;
  readonly instrs: readonly DecodedInstr[];
}

function decodeFunctionBody(
  path: string,
  funcIndex: number,
  name: string,
  bodyBytes: Uint8Array,
  addressTaken: Set<number>,
): DecodedFunction {
  const reader = new BinaryReader(bodyBytes);
  const localGroups = reader.integer();
  for (let group = 0; group < localGroups; group++) {
    reader.integer();
    skipValueType(reader, path);
  }
  const instrs: DecodedInstr[] = [];
  let depth = 0;
  for (;;) {
    const instr = decodeOpcode(path, reader, reader.byte(), addressTaken);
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
  return { funcIndex, name, instrs };
}

interface ControlFrame {
  readonly kind: "func" | "block" | "loop" | "if" | "try_table";
  readonly startIdx: number;
  elseIdx?: number;
  endIdx: number;
  branchTarget: number;
}

interface TryTableScope {
  readonly startIdx: number;
  readonly endIdx: number;
  readonly catchTargets: readonly number[];
}

interface FunctionCfg {
  readonly succ: readonly (readonly number[])[];
  readonly preds: readonly (readonly number[])[];
  readonly catchTargets: readonly number[];
  readonly tryTables: readonly TryTableScope[];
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

function connectCfgInstruction(
  index: number,
  last: number,
  instr: DecodedInstr,
  blockFrames: ReadonlyMap<number, ControlFrame>,
  elseFrames: ReadonlyMap<number, ControlFrame>,
  branchTargets: ReadonlyMap<number, readonly ControlFrame[]>,
  addEdge: (from: number, to: number) => void,
): void {
  if (
    instr.kind === "unreachable" ||
    instr.kind === "return" ||
    instr.kind === "return_call" ||
    instr.kind === "return_call_indirect" ||
    instr.kind === "throw"
  ) {
    return;
  }
  if (instr.kind === "br" || instr.kind === "br_table") {
    for (const frame of branchTargets.get(index)!) addEdge(index, frame.branchTarget);
    return;
  }
  if (instr.kind === "br_if") {
    addEdge(index, index + 1);
    addEdge(index, branchTargets.get(index)![0]!.branchTarget);
    return;
  }
  if (instr.kind === "if") {
    const frame = blockFrames.get(index)!;
    addEdge(index, index + 1);
    addEdge(index, frame.elseIdx !== undefined ? frame.elseIdx + 1 : frame.endIdx + 1);
    return;
  }
  if (instr.kind === "else") {
    addEdge(index, elseFrames.get(index)!.endIdx + 1);
    return;
  }
  if (instr.kind === "end") {
    if (index < last) addEdge(index, index + 1);
    return;
  }
  addEdge(index, index + 1);
}

function buildFunctionCfg(path: string, fn: DecodedFunction): FunctionCfg {
  const { instrs, name } = fn;
  const last = instrs.length - 1;
  const root: ControlFrame = { kind: "func", startIdx: -1, endIdx: last, branchTarget: last };
  const stack: ControlFrame[] = [root];
  const blockFrames = new Map<number, ControlFrame>();
  const elseFrames = new Map<number, ControlFrame>();
  const branchTargets = new Map<number, ControlFrame[]>();
  const rawTryTables: { readonly frame: ControlFrame; readonly targets: ControlFrame[] }[] = [];

  for (let index = 0; index < instrs.length; index++) {
    const instr = instrs[index]!;
    if (
      instr.kind === "block" ||
      instr.kind === "loop" ||
      instr.kind === "if" ||
      instr.kind === "try_table"
    ) {
      const catchFrames =
        instr.kind === "try_table" && instr.labels
          ? instr.labels.map((label) => resolveControlLabel(path, name, stack, label))
          : undefined;
      const frame: ControlFrame = {
        kind: instr.kind,
        startIdx: index,
        endIdx: -1,
        branchTarget: -1,
      };
      if (catchFrames) rawTryTables.push({ frame, targets: catchFrames });
      stack.push(frame);
      blockFrames.set(index, frame);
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

  const succ: number[][] = Array.from({ length: instrs.length }, () => []);
  const preds: number[][] = Array.from({ length: instrs.length }, () => []);
  const addEdge = (from: number, to: number) => {
    if (succ[from]!.includes(to)) return;
    succ[from]!.push(to);
    preds[to]!.push(from);
  };
  for (let index = 0; index < instrs.length; index++) {
    connectCfgInstruction(
      index,
      last,
      instrs[index]!,
      blockFrames,
      elseFrames,
      branchTargets,
      addEdge,
    );
  }
  const tryTables: TryTableScope[] = rawTryTables.map(({ frame, targets }) => ({
    startIdx: frame.startIdx,
    endIdx: frame.endIdx,
    catchTargets: Array.from(new Set(targets.map((target) => target.branchTarget))),
  }));
  const catchTargets = Array.from(new Set(tryTables.flatMap((scope) => scope.catchTargets)));
  return { succ, preds, catchTargets, tryTables };
}

function reachableNodes(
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

function isCallInstr(instr: DecodedInstr): boolean {
  return (
    instr.kind === "call" ||
    instr.kind === "return_call" ||
    instr.kind === "call_indirect" ||
    instr.kind === "return_call_indirect"
  );
}

function landingCallSites(fn: DecodedFunction, landingTargets: ReadonlySet<number>): number[] {
  const sites: number[] = [];
  for (let index = 0; index < fn.instrs.length; index++) {
    const instr = fn.instrs[index]!;
    if (
      (instr.kind === "call" || instr.kind === "return_call") &&
      landingTargets.has(instr.index!)
    ) {
      sites.push(index);
    }
  }
  return sites;
}

function verifyFrameFreeLandingHelper(
  path: string,
  fn: DecodedFunction,
  cfg: FunctionCfg,
  sites: readonly number[],
  stackPointerGlobal: number,
  addressTaken: ReadonlySet<number>,
  exportedFuncs: ReadonlySet<number>,
): void {
  assert.ok(
    !addressTaken.has(fn.funcIndex) && !exportedFuncs.has(fn.funcIndex),
    `${path}: fork landing helper ${fn.name} must not be exported or address-taken`,
  );
  if (stackPointerGlobal >= 0) {
    const hasSpMutation = fn.instrs.some(
      (instr) => instr.kind === "global_set" && instr.index === stackPointerGlobal,
    );
    assert.ok(
      !hasSpMutation,
      `${path}: fork landing helper ${fn.name} allocates a post-snapshot stack frame`,
    );
  }
  const siteSet = new Set(sites);
  const preSeeds: number[] = [];
  const postSeeds: number[] = [];
  for (const site of sites) {
    for (const pred of cfg.preds[site]!) preSeeds.push(pred);
    for (const next of cfg.succ[site]!) postSeeds.push(next);
  }
  const preNodes = reachableNodes(cfg.preds, preSeeds, siteSet);
  for (const node of preNodes) {
    if (siteSet.has(node)) continue;
    assert.ok(
      !isCallInstr(fn.instrs[node]!),
      `${path}: fork landing helper ${fn.name} calls an unverified function before fork_restore`,
    );
  }
  const postNodes = reachableNodes(cfg.succ, postSeeds);
  for (const node of postNodes) {
    const instr = fn.instrs[node]!;
    assert.ok(
      instr.kind !== "mem_load",
      `${path}: fork landing helper ${fn.name} reads linear memory after fork_restore`,
    );
    assert.ok(
      !isCallInstr(instr),
      `${path}: fork landing helper ${fn.name} calls an unverified function after fork_restore`,
    );
  }
}

function findOwningCatchForward(
  cfg: FunctionCfg,
  site: number,
  siteSet: ReadonlySet<number>,
): Set<number> | undefined {
  const enclosing = cfg.tryTables
    .filter((scope) => scope.startIdx < site && site < scope.endIdx && scope.catchTargets.length > 0)
    .toSorted((left, right) => right.startIdx - left.startIdx);
  for (const scope of enclosing) {
    const forward = reachableNodes(cfg.succ, scope.catchTargets, siteSet);
    if (forward.has(site)) return forward;
  }
  const fallback = reachableNodes(cfg.succ, cfg.catchTargets, siteSet);
  return fallback.has(site) ? fallback : undefined;
}

function verifyEhLandingSite(
  path: string,
  fn: DecodedFunction,
  cfg: FunctionCfg,
  site: number,
  siteSet: ReadonlySet<number>,
  stackPointerGlobal: number,
): void {
  const forwardFromCatch = findOwningCatchForward(cfg, site, siteSet);
  assert.ok(
    forwardFromCatch !== undefined,
    `${path}: fork landing site in ${fn.name} is not reachable from a standard EH try_table catch`,
  );
  if (stackPointerGlobal < 0) return;
  const backwardToLanding = reachableNodes(cfg.preds, cfg.preds[site]!, siteSet);
  const landingPre = new Set<number>();
  for (const node of forwardFromCatch) {
    if (!siteSet.has(node) && backwardToLanding.has(node)) landingPre.add(node);
  }
  const writtenInLandingPre = new Set<number>();
  for (const node of landingPre) {
    const instr = fn.instrs[node]!;
    if (instr.kind === "local_write") writtenInLandingPre.add(instr.index!);
  }
  for (const node of landingPre) {
    const instr = fn.instrs[node]!;
    if (instr.kind !== "global_set" || instr.index !== stackPointerGlobal) continue;
    const preds = cfg.preds[node]!;
    const prev = node > 0 ? fn.instrs[node - 1] : undefined;
    const restoresPreCatchFrame =
      preds.length === 1 &&
      preds[0] === node - 1 &&
      prev?.kind === "local_get" &&
      !writtenInLandingPre.has(prev.index!);
    assert.ok(
      restoresPreCatchFrame,
      `${path}: fork landing path in ${fn.name} allocates or mutates __stack_pointer before fork_restore`,
    );
  }
}

function verifyEhLandingFunction(
  path: string,
  fn: DecodedFunction,
  cfg: FunctionCfg,
  sites: readonly number[],
  stackPointerGlobal: number,
): void {
  const siteSet = new Set(sites);
  for (const site of sites) {
    verifyEhLandingSite(path, fn, cfg, site, siteSet, stackPointerGlobal);
  }
}

function isEhLandingConnected(cfg: FunctionCfg, sites: readonly number[]): boolean {
  if (cfg.catchTargets.length === 0) return false;
  const fwd = reachableNodes(cfg.succ, cfg.catchTargets, new Set(sites));
  return sites.every((site) => fwd.has(site));
}

function verifyForkCallGraph(
  path: string,
  functions: readonly DecodedFunction[],
  forkRestoreIndex: number,
  stackPointerGlobal: number,
  addressTaken: ReadonlySet<number>,
  exportedFuncs: ReadonlySet<number>,
  startFunc: number | undefined,
): void {
  assert.ok(
    !addressTaken.has(forkRestoreIndex) &&
      !exportedFuncs.has(forkRestoreIndex) &&
      startFunc !== forkRestoreIndex,
    `${path}: runtime_proc.fork_restore must not be exported, address-taken, or the start function`,
  );
  const cfgs = new Map<number, FunctionCfg>();
  const cfgOf = (fn: DecodedFunction): FunctionCfg => {
    const cached = cfgs.get(fn.funcIndex);
    if (cached) return cached;
    const built = buildFunctionCfg(path, fn);
    cfgs.set(fn.funcIndex, built);
    return built;
  };
  const verifiedHelpers = new Set<number>();
  const verifiedEhFunctions = new Set<number>();
  const landingTargets = new Set<number>([forkRestoreIndex]);
  const frontier: number[] = [forkRestoreIndex];

  for (let head = 0; head < frontier.length; head++) {
    const target = frontier[head]!;
    const targetOnly = new Set([target]);
    let callerCount = 0;
    for (const fn of functions) {
      if (landingCallSites(fn, targetOnly).length === 0) continue;
      callerCount++;
      assert.ok(
        !verifiedHelpers.has(fn.funcIndex),
        `${path}: recursive fork landing helper cycle involving ${fn.name}`,
      );
      const cfg = cfgOf(fn);
      const allSites = landingCallSites(fn, landingTargets);
      if (isEhLandingConnected(cfg, allSites)) {
        verifyEhLandingFunction(path, fn, cfg, allSites, stackPointerGlobal);
        verifiedEhFunctions.add(fn.funcIndex);
        continue;
      }
      verifiedEhFunctions.delete(fn.funcIndex);
      assert.notEqual(
        startFunc,
        fn.funcIndex,
        `${path}: fork landing helper ${fn.name} must not be the start function`,
      );
      verifyFrameFreeLandingHelper(
        path,
        fn,
        cfg,
        allSites,
        stackPointerGlobal,
        addressTaken,
        exportedFuncs,
      );
      verifiedHelpers.add(fn.funcIndex);
      landingTargets.add(fn.funcIndex);
      frontier.push(fn.funcIndex);
    }
    const missingMessage =
      target === forkRestoreIndex
        ? `${path}: no function calls runtime_proc.fork_restore`
        : `${path}: fork landing helper (func ${target}) is disconnected from any standard EH try_table caller`;
    assert.ok(callerCount > 0, missingMessage);
  }
  assert.ok(
    verifiedEhFunctions.size > 0,
    `${path}: fork_restore is not connected to any standard EH try_table catch`,
  );
}

function inspectAndVerifyForkBinary(
  path: string,
  bytes: Uint8Array,
  forkRestoreIndex: number,
  importedFunctionCount: number,
  hasImportedTag: boolean,
): void {
  const reader = new BinaryReader(bytes);
  reader.slice(8);
  let hasTagSection = false;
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
    else if (kind === 6) stackPointerGlobal = inspectGlobalSection(path, section, addressTaken);
    else if (kind === 7) inspectExportSection(section, exportedFuncs, exportedGlobals);
    else if (kind === 8) startFunc = section.integer();
    else if (kind === 9) inspectElementSection(path, section, addressTaken);
    else if (kind === 10) codeSectionBytes = payload;
    else if (kind === 11) inspectDataSection(path, section, addressTaken);
    else if (kind === 13) hasTagSection = section.integer() > 0;
  }

  assert.ok(
    hasTagSection || hasImportedTag,
    `${path}: fork guest is missing a Wasm exception tag for SjLj`,
  );
  verifyStackPointerIdentity(path, stackPointerGlobal, globalNames, exportedGlobals);
  assert.ok(codeSectionBytes !== undefined, `${path}: fork guest is missing a code section`);

  const codeReader = new BinaryReader(codeSectionBytes);
  const bodyCount = codeReader.integer();
  const functions: DecodedFunction[] = [];
  for (let bodyIndex = 0; bodyIndex < bodyCount; bodyIndex++) {
    const funcIndex = importedFunctionCount + bodyIndex;
    const name = funcNames.get(funcIndex) ?? `func[${funcIndex}]`;
    const bodyBytes = codeReader.slice(codeReader.integer());
    functions.push(decodeFunctionBody(path, funcIndex, name, bodyBytes, addressTaken));
  }
  verifyForkCallGraph(
    path,
    functions,
    forkRestoreIndex,
    stackPointerGlobal,
    addressTaken,
    exportedFuncs,
    startFunc,
  );
}

/**
 * Layer 3 binary verification for Waffle's opt-in C fork-to-exec profile:
 * decodes Wasm sections and function bodies directly (no objdump regexes) to enforce
 * standard exnref EH connectivity, immutable global/data/element/table state, and
 * frame-safe `fork_restore` landing paths.
 */
export function verifyForkProfile(
  path: string,
  bytes: Uint8Array,
  module: WebAssembly.Module,
  mode?: ForkProfileVerification,
): void {
  if (mode === undefined) return;
  const imports = WebAssembly.Module.imports(module);
  const imported = imports
    .filter((entry) => entry.module === "runtime_proc")
    .map((entry) => entry.name);
  if (mode === "none") {
    for (const name of forkProfileImports) {
      assert.ok(
        !imported.includes(name),
        `${path}: non-fork guest must not import runtime_proc.${name}`,
      );
    }
    return;
  }
  for (const name of forkProfileImports) {
    assert.ok(imported.includes(name), `${path}: fork guest is missing runtime_proc.${name}`);
  }
  for (const entry of imports) {
    assert.ok(
      entry.kind !== "table" && entry.kind !== "global",
      `${path}: fork profile forbids imported ${entry.kind} ${entry.module}.${entry.name}`,
    );
  }
  const functionImports = imports.filter((entry) => entry.kind === "function");
  const forkRestoreIndex = functionImports.findIndex(
    (entry) => entry.module === "runtime_proc" && entry.name === "fork_restore",
  );
  const hasImportedTag = imports.some((entry) => String(entry.kind) === "tag");
  inspectAndVerifyForkBinary(
    path,
    bytes,
    forkRestoreIndex,
    functionImports.length,
    hasImportedTag,
  );
}
