import {
  WASM_MEMORY_NAME,
  WasmCustomSection,
  WasmImportKind,
  WasmImportModule,
  WasmSection,
  WasmValType,
} from "../memory/wasm-format.js";
import { decodeWasmLimits } from "../memory/declarations.js";
import { ExecutableFormatError } from "../proc/start-errno.js";
import { decodeDylinkMemoryInfo, readDylinkSubsections, type MemoryInfo } from "./dylink.js";

export type { MemoryInfo };
export interface FunctionSignature {
  readonly params: readonly number[];
  readonly results: readonly number[];
}
export interface FunctionExport extends FunctionSignature {
  readonly index: number;
  /** False when the export re-exports one of the module's own function imports. */
  readonly defined: boolean;
}
interface FunctionImport extends FunctionSignature {
  readonly module: string;
  readonly name: string;
  readonly index: number;
  readonly binding: "required" | "weak";
}
export interface GlobalType {
  readonly value: typeof WasmValType.I32;
  readonly mutable: boolean;
}
export interface GlobalImport extends GlobalType {
  readonly module: string;
  readonly name: string;
  readonly index: number;
}
interface ImportInfo {
  readonly module: string;
  readonly name: string;
  readonly flags: 0x11;
}
export interface ModuleProfile {
  readonly passiveData: boolean;
  readonly baseOffsets: { readonly memory: number; readonly table: number };
  readonly functions: ReadonlyMap<string, FunctionExport>;
  readonly memory: MemoryInfo | undefined;
  readonly functionImports: readonly FunctionImport[];
  readonly globalImports: readonly GlobalImport[];
  readonly globalExports: ReadonlyMap<string, GlobalType>;
  readonly importInfo: readonly ImportInfo[];
  /** A position-independent executable core: imports memory, table, bases and stack. */
  readonly pie: boolean;
  /** PIE core exports whose constant value is an address relative to __memory_base. */
  readonly relativeExports: ReadonlySet<string>;
}

export function invalid(member: string, message: string): never {
  throw new ExecutableFormatError(`link ${member}: ${message}`);
}

class Reader {
  position = 0;
  constructor(
    readonly bytes: Uint8Array,
    readonly member: string,
  ) {}
  byte(): number {
    const byte = this.bytes[this.position++];
    if (byte === undefined) invalid(this.member, "truncated binary");
    return byte;
  }
  u32(): number {
    let result = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = this.byte();
      if (shift === 28 && byte > 15) invalid(this.member, "u32 overflow");
      result += (byte & 127) * 2 ** shift;
      if (byte < 128) return result;
    }
    return invalid(this.member, "invalid u32");
  }
  take(size: number): Reader {
    if (size > this.bytes.length - this.position) invalid(this.member, "truncated section");
    const start = this.position;
    this.position += size;
    return new Reader(this.bytes.subarray(start, this.position), this.member);
  }
  name(): string {
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        this.take(this.u32()).bytes,
      );
    } catch (error) {
      if (error instanceof TypeError) invalid(this.member, "invalid UTF-8 name");
      throw error;
    }
  }
  done(): void {
    if (this.position !== this.bytes.length) invalid(this.member, "unexpected trailing bytes");
  }
}

/** Relocatable images may import a shared memory (flags 3); memory64 stays unsupported. */
function limits(reader: Reader, shared = false): void {
  decodeWasmLimits(
    () => reader.u32(),
    (flags) => {
      if (flags > 1 && !(shared && flags === 3))
        invalid(reader.member, "shared/memory64 limits are unsupported");
    },
  );
}

const IMPORTED_BASES: readonly string[] = ["__memory_base", "__table_base"];

/** `env.__memory_base` or `env.__table_base`: where the loader placed this image. */
export function isImportedBase(namespace: string, name: string): boolean {
  return namespace === WasmImportModule.Env && IMPORTED_BASES.includes(name);
}

function importGlobal(
  reader: Reader,
  relocatable: boolean,
  core: boolean,
  namespace: string,
  name: string,
  index: number,
): GlobalImport {
  if (!relocatable) invalid(reader.member, "core must own its globals");
  if (reader.byte() !== WasmValType.I32)
    invalid(reader.member, "only i32 global imports are supported");
  const mutable = reader.byte();
  if (mutable > 1) invalid(reader.member, "invalid global mutability");
  if (core && namespace === "GOT.mem" && !["__stack_low", "__stack_high"].includes(name))
    invalid(reader.member, `core GOT.mem.${name} is unsupported`);
  if (namespace === "env" && name === "__stack_pointer" && mutable !== 1)
    invalid(reader.member, `${core ? "core" : "side"} stack pointer must be mutable i32`);
  if (isImportedBase(namespace, name) && mutable !== 0)
    invalid(reader.member, `${core ? "core" : "side"} bases must be immutable i32`);
  if (namespace.startsWith("GOT.") && mutable !== 1)
    invalid(reader.member, `${namespace} requires mutable i32 address globals`);
  if (!["env", "GOT.mem", "GOT.func"].includes(namespace))
    invalid(
      reader.member,
      `${core ? "core" : "side"} globals must import env, GOT.mem or GOT.func`,
    );
  return { module: namespace, name, index, value: WasmValType.I32, mutable: mutable === 1 };
}

function importTable(
  reader: Reader,
  relocatable: boolean,
  core: boolean,
  namespace: string,
  name: string,
): void {
  if (reader.byte() !== WasmValType.FuncRef)
    invalid(reader.member, "only funcref tables are supported");
  limits(reader);
  if (relocatable && (namespace !== WasmImportModule.Env || name !== "__indirect_function_table"))
    invalid(
      reader.member,
      `${core ? "core" : "side"} table must import env.__indirect_function_table`,
    );
}

function importMemory(
  reader: Reader,
  relocatable: boolean,
  core: boolean,
  namespace: string,
  name: string,
): void {
  limits(reader, relocatable);
  if (relocatable && (namespace !== WasmImportModule.Env || name !== WASM_MEMORY_NAME))
    invalid(reader.member, `${core ? "core" : "side"} memory must import env.memory`);
}

/** A plain core defines its memory and table; a relocatable image imports exactly one of each. */
function requireImportedLayout(
  member: string,
  relocatable: boolean,
  core: boolean,
  memories: number,
  tables: number,
): void {
  if (!relocatable && (memories || tables))
    invalid(member, "core must define its own memory and table");
  if (memories > 1 || tables > 1) invalid(member, "multiple memories/tables are unsupported");
  if (relocatable && (memories !== 1 || tables !== 1))
    invalid(member, `${core ? "core" : "side"} requires one imported memory and table`);
}

function imports(
  reader: Reader,
  relocatable: boolean,
  core: boolean,
  types: readonly FunctionSignature[],
) {
  const globals: GlobalImport[] = [];
  const functions: FunctionImport[] = [];
  let memories = 0;
  let tables = 0;
  const count = reader.u32();
  for (let i = 0; i < count; i++) {
    const namespace = reader.name(),
      name = reader.name(),
      kind = reader.byte();
    const got = namespace === "GOT.mem" || namespace === "GOT.func";
    if (namespace.startsWith("GOT.") && (!got || !relocatable || kind !== WasmImportKind.Global))
      invalid(reader.member, `unsupported ${namespace}.${name}`);
    switch (kind) {
      case WasmImportKind.Function:
        functions.push({
          ...functionType(reader, types),
          module: namespace,
          name,
          index: functions.length,
          binding: "required",
        });
        break;
      case WasmImportKind.Table:
        importTable(reader, relocatable, core, namespace, name);
        tables++;
        break;
      case WasmImportKind.Memory:
        importMemory(reader, relocatable, core, namespace, name);
        memories++;
        break;
      case WasmImportKind.Global:
        globals.push(importGlobal(reader, relocatable, core, namespace, name, globals.length));
        break;
      default:
        invalid(reader.member, "tags and unknown import kinds are unsupported");
    }
  }
  requireImportedLayout(reader.member, relocatable, core, memories, tables);
  reader.done();
  return { globals, functions };
}

function readImportInfo(reader: Reader, records: ImportInfo[]): void {
  const count = reader.u32();
  for (let index = 0; index < count; index++) {
    const module = reader.name(),
      name = reader.name(),
      flags = reader.u32();
    if (records.some((record) => record.module === module && record.name === name))
      invalid(reader.member, `duplicate or conflicting import-info ${module}.${name}`);
    if (flags !== 0x11) invalid(reader.member, `unsupported import-info flags ${flags}`);
    records.push({ module, name, flags });
  }
}

function bindImports(
  functions: readonly FunctionImport[],
  globals: readonly GlobalImport[],
  records: readonly ImportInfo[],
  member: string,
  core: boolean,
): readonly FunctionImport[] {
  for (const record of records) {
    const functionImport =
      record.module === "env" &&
      functions.some((entry) => entry.module === record.module && entry.name === record.name);
    const stackImport =
      core &&
      record.module === "env" &&
      ["__stack_low", "__stack_high"].includes(record.name) &&
      globals.some((entry) => entry.module === "GOT.mem" && entry.name === record.name);
    if (!functionImport && !stackImport)
      invalid(
        member,
        `import-info ${record.module}.${record.name} must name an imported env function`,
      );
  }
  for (const entry of globals) {
    if (!core || entry.module !== "GOT.mem") continue;
    if (!records.some((record) => record.module === "env" && record.name === entry.name))
      invalid(member, `core GOT.mem.${entry.name} requires weak import-info`);
  }
  return functions.map((entry) => ({
    ...entry,
    binding: records.some((record) => record.module === entry.module && record.name === entry.name)
      ? "weak"
      : "required",
  }));
}

function dylink(reader: Reader): { memory: MemoryInfo; importInfo: readonly ImportInfo[] } {
  const payload = reader.bytes.subarray(reader.position);
  reader.position = reader.bytes.length;
  const fail = (message: string): never => invalid(reader.member, message);
  let info: MemoryInfo | undefined;
  const importInfo: ImportInfo[] = [];
  readDylinkSubsections(payload, fail, (kind, start, end) => {
    if (kind === 1 && !info) {
      info = decodeDylinkMemoryInfo(payload, start, end, fail);
      return;
    }
    const part = new Reader(payload.subarray(start, end), reader.member);
    if (kind === 2 && part.u32() === 0) {
      // Dependencies are explicit core imports, not a filesystem search policy.
      part.done();
      return;
    }
    if (kind === 4) {
      readImportInfo(part, importInfo);
      part.done();
      return;
    }
    invalid(reader.member, `unsupported dylink.0 subsection ${kind}`);
  });
  if (!info) invalid(reader.member, "dylink.0 lacks memory-info");
  return { memory: info, importInfo };
}

function signed32(reader: Reader): number {
  let result = 0,
    shift = 0,
    byte: number;
  do {
    if (shift > 28) invalid(reader.member, "i32 constant overflow");
    byte = reader.byte();
    result |= (byte & 127) << shift;
    shift += 7;
  } while (byte >= 128);
  return shift < 32 && byte & 64 ? result | (-1 << shift) : result;
}

/** Reads `global.get base` with an optional `i32.const k; i32.add` (extended-const). */
function baseOffset(reader: Reader, bases: ReadonlySet<number>, message: string) {
  const base = reader.u32();
  if (!bases.has(base)) invalid(reader.member, message);
  let opcode = reader.byte(),
    offset = 0;
  if (opcode === 0x41) {
    offset = signed32(reader);
    if (reader.byte() !== 0x6a) invalid(reader.member, message);
    opcode = reader.byte();
  }
  if (opcode !== 0x0b) invalid(reader.member, message);
  return { base, offset };
}

function segmentOffset(reader: Reader, global: number | undefined): number {
  const message = "side segment offset must be its imported base global plus a constant";
  if (global === undefined || reader.byte() !== 0x23) invalid(reader.member, message);
  return baseOffset(reader, new Set([global]), message).offset;
}

function segments(
  reader: Reader,
  profile: MemoryInfo,
  global: number | undefined,
  data: boolean,
): boolean {
  const count = reader.u32();
  const reservation = data ? profile.memorySize : profile.tableSize;
  const active: [number, number][] = [];
  let passive = false,
    total = 0;
  for (let index = 0; index < count; index++) {
    const flag = reader.u32();
    let start: number | undefined;
    if (data && flag === 1) passive = true;
    else if (flag === 0) start = segmentOffset(reader, global);
    else invalid(reader.member, "unsupported side segment kind");
    const size = reader.u32();
    total += size;
    if (total > reservation) invalid(reader.member, "segments exceed dylink.0 reservation");
    if (start !== undefined && (start < 0 || start + size > reservation))
      invalid(reader.member, "active segment exceeds dylink.0 reservation");
    if (start !== undefined) active.push([start, start + size]);
    if (data) reader.take(size);
    else for (let item = 0; item < size; item++) reader.u32();
  }
  reader.done();
  active.sort((left, right) => left[0] - right[0]);
  for (let index = 1; index < active.length; index++) {
    if (active[index]![0] < active[index - 1]![1])
      invalid(reader.member, "overlapping active side segments");
  }
  return passive;
}

function functionTypes(reader: Reader): readonly FunctionSignature[] {
  const signatures: FunctionSignature[] = [];
  const count = reader.u32();
  for (let index = 0; index < count; index++) {
    if (reader.byte() !== 0x60) invalid(reader.member, "only function types are supported");
    const params = Array.from({ length: reader.u32() }, () => reader.byte());
    const results = Array.from({ length: reader.u32() }, () => reader.byte());
    signatures.push({ params, results });
  }
  reader.done();
  return signatures;
}

function functionType(reader: Reader, types: readonly FunctionSignature[]): FunctionSignature {
  const index = reader.u32();
  return types[index] ?? invalid(reader.member, `invalid function type index ${index}`);
}

function functionExports(
  sections: Map<number, Reader>,
  types: readonly FunctionSignature[],
  imported: readonly FunctionSignature[],
  member: string,
): ReadonlyMap<string, FunctionExport> {
  const defined = sectionReader(sections, WasmSection.Function, member),
    size = defined.u32();
  const signatures = imported.concat(
    Array.from({ length: size }, () => functionType(defined, types)),
  );
  defined.done();
  const exports = sectionReader(sections, WasmSection.Export, member),
    result = new Map<string, FunctionExport>();
  const exported = exports.u32();
  for (let index = 0; index < exported; index++) {
    const name = exports.name(),
      kind = exports.byte(),
      target = exports.u32();
    if (kind !== 0) continue;
    const signature = signatures[target];
    if (!signature) invalid(member, `invalid function export ${name}`);
    result.set(name, { ...signature, index: target, defined: target >= imported.length });
  }
  exports.done();
  return result;
}

export function requireSignature(
  profile: ModuleProfile,
  member: string,
  name: string,
  params: readonly number[],
  results: readonly number[],
): void {
  const signature = profile.functions.get(name);
  if (!signature || !sameSignature(signature, { params, results }))
    invalid(member, `export ${name} has an unsupported Wasm signature`);
}

export function sameSignature(left: FunctionSignature, right: FunctionSignature): boolean {
  return left.params.join() === right.params.join() && left.results.join() === right.results.join();
}

interface BaseInfo {
  readonly kind: "memory" | "table";
  readonly size: number;
}

function relativeGlobal(
  reader: Reader,
  bases: ReadonlyMap<number, BaseInfo>,
  offsets: Record<"memory" | "table", number>,
  message: string,
): void {
  const { base, offset } = baseOffset(reader, new Set(bases.keys()), message);
  const info = bases.get(base)!;
  if (offset < 0 || offset > info.size)
    invalid(reader.member, "relative global exceeds dylink.0 reservation");
  offsets[info.kind] = Math.max(offsets[info.kind], offset);
}

function definedGlobals(globals: Reader, member: string, bases: ReadonlyMap<number, BaseInfo>) {
  const result: GlobalType[] = [];
  const offsets = { memory: 0, table: 0 };
  const constant: boolean[] = [];
  const count = globals.u32();
  for (let index = 0; index < count; index++) {
    const value = globals.byte(),
      mutable = globals.byte();
    if (value !== WasmValType.I32 || mutable > 1)
      invalid(member, "only defined i32 globals are supported");
    result.push({ value, mutable: mutable === 1 });
    const opcode = globals.byte();
    constant.push(opcode === 0x41);
    const message = "globals require i32.const or imported-base relative initializers";
    if (opcode === 0x23) relativeGlobal(globals, bases, offsets, message);
    else if (opcode !== 0x41) invalid(member, message);
    else signed32(globals);
    if (opcode === 0x41 && globals.byte() !== 0x0b)
      invalid(member, "unsupported global initializer");
  }
  globals.done();
  return { globals: result, offsets, constant };
}

function coreLayout(sections: Map<number, Reader>, member: string): void {
  const table = sections.get(WasmSection.Table),
    memory = sections.get(WasmSection.Memory);
  if (!table || table.u32() !== 1 || table.byte() !== WasmValType.FuncRef)
    invalid(member, "core requires one defined funcref table");
  limits(table);
  table.done();
  if (!memory || memory.u32() !== 1) invalid(member, "core requires one defined memory");
  limits(memory);
  memory.done();
}

function globalExports(
  exports: Reader,
  globals: readonly GlobalType[],
  member: string,
): ReadonlyMap<string, GlobalType> {
  const result = new Map<string, GlobalType>();
  const size = exports.u32();
  for (let index = 0; index < size; index++) {
    const name = exports.name(),
      kind = exports.byte(),
      target = exports.u32();
    if (kind !== 3) continue;
    const type = globals[target];
    if (!type) invalid(member, `invalid global export ${name}`);
    result.set(name, type);
  }
  exports.done();
  return result;
}

function importedBases(imports: readonly GlobalImport[], memory: MemoryInfo | undefined) {
  const bases = new Map<number, BaseInfo>();
  if (!memory) return bases;
  for (const entry of imports) {
    if (entry.module !== "env" || entry.mutable) continue;
    if (entry.name === "__memory_base")
      bases.set(entry.index, { kind: "memory", size: memory.memorySize });
    if (entry.name === "__table_base")
      bases.set(entry.index, { kind: "table", size: memory.tableSize });
  }
  return bases;
}

/** PIE core immutable exports with a constant initializer: addresses relative to __memory_base. */
function relativeConstantExports(
  exports: Reader,
  imported: number,
  defined: { readonly globals: readonly GlobalType[]; readonly constant: readonly boolean[] },
): ReadonlySet<string> {
  const relative = new Set<string>();
  for (let index = 0, size = exports.u32(); index < size; index++) {
    const name = exports.name(),
      kind = exports.byte(),
      local = exports.u32() - imported;
    if (kind === 3 && local >= 0 && defined.constant[local] && !defined.globals[local]!.mutable)
      relative.add(name);
  }
  return relative;
}

const WASM_HEADER = "0,97,115,109,1,0,0,0";
const LINKING_SECTION = /^(dylink|linking|reloc\.)/;
/** An absent vector section reads as a zero count. */
const EMPTY_VECTOR = new Uint8Array([0]);

function sectionReader(sections: ReadonlyMap<number, Reader>, id: number, member: string): Reader {
  return new Reader(sections.get(id)?.bytes ?? EMPTY_VECTOR, member);
}

/** Splits a module into its known sections and the one dylink.0 it may carry. */
function readSections(bytes: Uint8Array, member: string) {
  const reader = new Reader(bytes, member);
  if (reader.take(8).bytes.join() !== WASM_HEADER) invalid(member, "invalid wasm header");
  let linking: ReturnType<typeof dylink> | undefined;
  const sections = new Map<number, Reader>();
  while (reader.position < bytes.length) {
    const id = reader.byte(),
      section = reader.take(reader.u32());
    if (id !== WasmSection.Custom) {
      if (sections.has(id)) invalid(member, `duplicate section ${id}`);
      sections.set(id, section);
      continue;
    }
    const name = section.name();
    if (name === WasmCustomSection.Dylink0 && !linking) linking = dylink(section);
    else if (LINKING_SECTION.test(name)) invalid(member, `unsupported custom section ${name}`);
  }
  if (sections.has(WasmSection.Start)) invalid(member, "true Wasm start sections are unsupported");
  if (sections.has(WasmSection.Tag)) invalid(member, "exception tags are unsupported");
  return { sections, linking };
}

/** A relocatable image shares the core's stack, table and memory; its segments fit dylink.0. */
function relocatableLayout(
  sections: ReadonlyMap<number, Reader>,
  memory: MemoryInfo,
  globalImports: readonly GlobalImport[],
  member: string,
): boolean {
  if (!sections.has(WasmSection.Import)) invalid(member, "side requires imports");
  const base = (name: string) =>
    globalImports.find((entry) => entry.module === WasmImportModule.Env && entry.name === name)
      ?.index;
  if (base("__stack_pointer") === undefined)
    invalid(member, "side must import the core stack pointer");
  for (const id of [WasmSection.Table, WasmSection.Memory]) {
    const section = sections.get(id);
    if (section && section.u32() !== 0) invalid(member, "side cannot define tables or memory");
  }
  const data = sections.get(WasmSection.Data),
    elements = sections.get(WasmSection.Element);
  const passiveData = data ? segments(data, memory, base("__memory_base"), true) : false;
  if (elements) segments(elements, memory, base("__table_base"), false);
  return passiveData;
}

export function inspectProfile(bytes: Uint8Array, member: string, side: boolean): ModuleProfile {
  const { sections, linking } = readSections(bytes, member);
  if (side && !linking) invalid(member, "side requires dylink.0");
  const memory = linking?.memory;
  const importInfo = linking?.importInfo ?? [];
  // A core with dylink.0 is a PIE member image: relocated like a side, entered like a core.
  const relocatable = Boolean(memory);
  const pie = relocatable && !side;
  const imported = sections.get(WasmSection.Import);
  const types = functionTypes(sectionReader(sections, WasmSection.Type, member));
  const entries = imported
    ? imports(imported, relocatable, pie, types)
    : { globals: [], functions: [] };
  const functionImports = bindImports(entries.functions, entries.globals, importInfo, member, pie);
  const importedGlobals: readonly GlobalType[] = entries.globals;
  const functions = functionExports(sections, types, functionImports, member);
  const bases = importedBases(entries.globals, memory);
  const defined = definedGlobals(
    sectionReader(sections, WasmSection.Global, member),
    member,
    bases,
  );
  const exportedGlobals = globalExports(
    sectionReader(sections, WasmSection.Export, member),
    importedGlobals.concat(defined.globals),
    member,
  );
  const relativeExports = pie
    ? relativeConstantExports(
        sectionReader(sections, WasmSection.Export, member),
        importedGlobals.length,
        defined,
      )
    : new Set<string>();
  const profile = {
    pie,
    relativeExports,
    baseOffsets: defined.offsets,
    functions,
    functionImports,
    memory,
    globalImports: entries.globals,
    globalExports: exportedGlobals,
    importInfo,
  };
  if (!memory) {
    coreLayout(sections, member);
    return { ...profile, passiveData: false };
  }
  return { ...profile, passiveData: relocatableLayout(sections, memory, entries.globals, member) };
}
