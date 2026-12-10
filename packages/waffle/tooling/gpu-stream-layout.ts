import { GpuOptionalBool, GpuWireType } from "../browser/gpu/wire-names.ts";
import { list, record, text, uint, type Field, type WireTables } from "./gpu-stream-model.ts";

/** Byte width of each fixed-size wire field; every field is also aligned to its width. */
const WireSize = { U16: 2, U32: 4, U64: 8 } as const;
type WireSize = (typeof WireSize)[keyof typeof WireSize];

/** `nullable_string` length word that encodes null. */
const nullStringLength = 0xffffffff;
/** Byte offset of the u32 record length in the command and completion header. */
const recordLengthOffset = 4;

/** Tooling encoder for independent layout checks. Not a guest import or browser replay. */
class Writer {
  readonly bytes: number[] = [];

  align(alignment: WireSize): void {
    while (this.bytes.length % alignment) this.bytes.push(0);
  }

  u16(value: unknown): void {
    this.integer(value, WireSize.U16, false);
  }

  u32(value: unknown): void {
    this.integer(value, WireSize.U32, false);
  }

  i32(value: unknown): void {
    this.integer(value, WireSize.U32, true);
  }

  u64(value: unknown): void {
    this.integer(value, WireSize.U64, false);
  }

  f32(value: unknown): void {
    this.float(value, WireSize.U32, (view, number) => view.setFloat32(0, number, true));
  }

  f64(value: unknown): void {
    this.float(value, WireSize.U64, (view, number) => view.setFloat64(0, number, true));
  }

  span(value: unknown): void {
    const bytes = value instanceof Uint8Array ? value : list(value).map((byte) => uint(byte, 255));
    this.u32(bytes.length);
    this.push(bytes);
  }

  string(value: unknown, nullable: boolean): void {
    if (nullable && value === null) {
      this.u32(nullStringLength);
      return;
    }
    const bytes = new TextEncoder().encode(text(value));
    this.u32(bytes.length);
    this.push(bytes);
    this.align(WireSize.U32);
  }

  private integer(value: unknown, size: WireSize, signed: boolean): void {
    this.align(size);
    const bits = integerBits(value, size, signed);
    for (let i = 0; i < size; i++) this.bytes.push(Number((bits >> BigInt(i * 8)) & 255n));
  }

  private float(
    value: unknown,
    size: WireSize,
    set: (view: DataView, number: number) => void,
  ): void {
    if (typeof value !== "number") throw new Error("Expected float");
    this.align(size);
    const bytes = new Uint8Array(size);
    set(new DataView(bytes.buffer), value);
    this.push(bytes);
  }

  private push(bytes: Iterable<number>): void {
    for (const byte of bytes) this.bytes.push(byte);
  }
}

function integerBits(value: unknown, size: number, signed: boolean): bigint {
  if (typeof value !== "bigint" && (typeof value !== "number" || !Number.isSafeInteger(value)))
    throw new Error("Expected exact integer");
  const bits = BigInt(value);
  const width = BigInt(size * 8);
  const min = signed ? -(1n << (width - 1n)) : 0n;
  const max = signed ? (1n << (width - 1n)) - 1n : (1n << width) - 1n;
  if (bits < min || bits > max) throw new Error("Integer outside wire bounds");
  return BigInt.asUintN(size * 8, bits);
}

/** WebGPU represents GPUSize64 as Number; reject truncation rather than rounding. */
export function gpuSafeNumber(value: bigint): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Error("Lossy WebGPU integer");
  return Number(value);
}

/** Explicit browser mappings, not a snake-case conversion of C enum names. */
export function gpuEnum(
  tables: WireTables,
  type: string,
  value: number,
): string | number | undefined {
  uint(value);
  const values = tables.enums[type];
  const name = values && Object.keys(values).find((key) => values[key] === value);
  if (!name) throw new Error(`Unknown ${type} value ${value}`);
  const mapped = tables.browserEnums[type]?.[name];
  if (mapped === null || mapped === undefined)
    throw new Error(`Unsupported browser ${type}.${name}`);
  return mapped === "@omit" ? undefined : mapped;
}

export function gpuFlags(tables: WireTables, type: string, value: bigint): number {
  const number = gpuSafeNumber(value);
  const allowed = Object.values(tables.browserEnums[type] ?? {}).filter(
    (item): item is number => typeof item === "number",
  );
  const mask = allowed.reduce((bits, item) => bits | item, 0);
  if ((BigInt(number) & ~BigInt(mask)) !== 0n) throw new Error(`Unsupported browser ${type} bits`);
  return number;
}

interface ScalarLayout {
  align: WireSize;
  write(writer: Writer, value: unknown): void;
}

function writeBool(writer: Writer, value: unknown): void {
  if (value !== true && value !== false) throw new Error("Expected boolean");
  writer.u32(value ? GpuOptionalBool.true : GpuOptionalBool.false);
}

function writeOptionalBool(writer: Writer, value: unknown): void {
  if (
    value !== GpuOptionalBool.false &&
    value !== GpuOptionalBool.true &&
    value !== GpuOptionalBool.undefined
  )
    throw new Error("Invalid WGPUOptionalBool");
  writer.u32(value);
}

function writeToken(writer: Writer, value: unknown): void {
  const token = uint(value);
  if (!token) throw new Error("Zero callback token");
  writer.u32(token);
  writer.u32(0);
}

function writeEnum(writer: Writer, tables: WireTables, type: string, value: unknown): void {
  const number = uint(value);
  if (!Object.values(tables.enums[type] ?? {}).includes(number))
    throw new Error("Unknown numeric C enum");
  writer.u32(number);
}

/** Wire types without a scalar encoder: `writeType` writes handles, raw bytes never reach a record. */
type ScalarWireType = Exclude<GpuWireType, typeof GpuWireType.handle | typeof GpuWireType.rawBytes>;

/** Alignment and encoder of each unprefixed wire type. */
const scalarLayouts: Record<ScalarWireType, ScalarLayout> = {
  [GpuWireType.uint16]: { align: WireSize.U16, write: (writer, value) => writer.u16(value) },
  [GpuWireType.uint32]: { align: WireSize.U32, write: (writer, value) => writer.u32(value) },
  [GpuWireType.int32]: { align: WireSize.U32, write: (writer, value) => writer.i32(value) },
  [GpuWireType.uint64]: { align: WireSize.U64, write: (writer, value) => writer.u64(value) },
  [GpuWireType.usize]: { align: WireSize.U64, write: (writer, value) => writer.u64(value) },
  [GpuWireType.float32]: { align: WireSize.U32, write: (writer, value) => writer.f32(value) },
  [GpuWireType.nullableFloat32]: {
    align: WireSize.U32,
    write: (writer, value) => writer.f32(value),
  },
  [GpuWireType.float64]: { align: WireSize.U64, write: (writer, value) => writer.f64(value) },
  [GpuWireType.float64Supertype]: {
    align: WireSize.U64,
    write: (writer, value) => writer.f64(value),
  },
  [GpuWireType.bool]: { align: WireSize.U32, write: writeBool },
  [GpuWireType.nullableBool]: { align: WireSize.U32, write: writeOptionalBool },
  [GpuWireType.string]: {
    align: WireSize.U32,
    write: (writer, value) => writer.string(value, false),
  },
  [GpuWireType.stringWithDefaultEmpty]: {
    align: WireSize.U32,
    write: (writer, value) => writer.string(value, false),
  },
  [GpuWireType.outString]: {
    align: WireSize.U32,
    write: (writer, value) => writer.string(value, false),
  },
  [GpuWireType.nullableString]: {
    align: WireSize.U32,
    write: (writer, value) => writer.string(value, true),
  },
  [GpuWireType.token]: { align: WireSize.U64, write: writeToken },
  [GpuWireType.bytes]: { align: WireSize.U32, write: (writer, value) => writer.span(value) },
};

function isScalarWireType(type: string): type is ScalarWireType {
  return Object.hasOwn(scalarLayouts, type);
}

function scalarLayout(type: string): ScalarLayout | undefined {
  return isScalarWireType(type) ? scalarLayouts[type] : undefined;
}

function alignment(type: string): WireSize {
  if (type.startsWith("bitflag.")) return WireSize.U64;
  return scalarLayout(type)?.align ?? WireSize.U32;
}

function writeHandle(writer: Writer, value: unknown, optional: boolean): void {
  if (value === null && optional) {
    writer.u32(0);
    writer.u32(0);
    return;
  }
  const handle = record(value);
  const id = uint(handle.id);
  const generation = uint(handle.generation);
  if (!id || !generation) throw new Error("Null or zero-generation handle");
  writer.u32(id);
  writer.u32(generation);
}

function writeFields(
  writer: Writer,
  tables: WireTables,
  members: readonly Field[],
  value: unknown,
): void {
  const input = record(value);
  for (const member of members) writeField(writer, tables, member, input[member.name]);
  for (const name of Object.keys(input)) {
    if (!members.some((member) => member.name === name))
      throw new Error(`Unknown or omitted field ${name}`);
  }
}

function writeChain(writer: Writer, tables: WireTables, name: string, value: unknown): void {
  const extensions = list(value);
  if (extensions.length > 1) throw new Error("At most one allowlisted chain extension");
  writer.u32(extensions.length);
  for (const extension of extensions) {
    const input = record(extension);
    const sType = uint(input.sType);
    const rule = tables.chains[name]?.find((entry) => entry.sType === sType);
    if (!rule) throw new Error("Unknown chain sType");
    writer.u32(sType);
    writeType(writer, tables, `struct.${rule.struct}`, input.value, false);
  }
}

function writeType(
  writer: Writer,
  tables: WireTables,
  type: string,
  value: unknown,
  optional: boolean,
): void {
  if (type.startsWith("object.") || type === GpuWireType.handle)
    return writeHandle(writer, value, optional);
  if (type.startsWith("chain.")) return writeChain(writer, tables, type.slice(6), value);
  if (type.startsWith("array<")) {
    const items = list(value);
    const element = type.slice(6, -1);
    writer.u32(items.length);
    writer.align(alignment(element));
    for (const item of items) writeType(writer, tables, element, item, false);
    return;
  }
  if (type.startsWith("struct.")) {
    const layout = tables.structs[type.slice(7)];
    if (!layout) throw new Error(`Unknown struct ${type}`);
    return writeFields(writer, tables, layout.fields, value);
  }
  writeScalar(writer, tables, type, value);
}

function writeScalar(writer: Writer, tables: WireTables, type: string, value: unknown): void {
  if (type.startsWith("enum.")) return writeEnum(writer, tables, type, value);
  if (type.startsWith("bitflag.")) return writer.u64(value);
  const layout = scalarLayout(type);
  if (!layout) throw new Error(`No layout encoder for ${type}`);
  layout.write(writer, value);
}

function writeField(writer: Writer, tables: WireTables, member: Field, value: unknown): void {
  if (member.optional && member.type.startsWith("struct.")) {
    writer.u32(value === null ? 0 : 1);
    if (value === null) return;
  }
  writer.align(alignment(member.type));
  writeType(writer, tables, member.type, value, member.optional);
}

function beginRecord(code: number): Writer {
  const writer = new Writer();
  writer.u16(code);
  writer.u16(0);
  writer.u32(0);
  return writer;
}

function finishRecord(
  writer: Writer,
  tables: WireTables,
  members: readonly Field[],
  value: unknown,
): Uint8Array {
  writeFields(writer, tables, members, value);
  writer.align(WireSize.U64);
  const bytes = Uint8Array.from(writer.bytes);
  new DataView(bytes.buffer).setUint32(recordLengthOffset, uint(bytes.length), true);
  return bytes;
}

export function encodeGpuCommand(tables: WireTables, name: string, value: unknown): Uint8Array {
  const call = tables.calls.find((entry) => entry.name === name);
  if (!call) throw new Error("Unknown selected command");
  return finishRecord(beginRecord(call.opcode), tables, call.fields, value);
}

export function encodeGpuStruct(tables: WireTables, name: string, value: unknown): Uint8Array {
  const writer = new Writer();
  writeType(writer, tables, `struct.${name}`, value, false);
  return Uint8Array.from(writer.bytes);
}

export function encodeGpuCompletion(
  tables: WireTables,
  name: string,
  token: number,
  status: number,
  value: unknown,
): Uint8Array {
  const completion = tables.completions.find((entry) => entry.name === name);
  if (!completion) throw new Error("Unknown completion");
  const writer = beginRecord(completion.kind);
  writer.u32(token);
  writer.i32(status);
  return finishRecord(writer, tables, completion.fields, value);
}

export function encodeGpuPrivate(tables: WireTables, name: string, value: unknown): Uint8Array {
  const layout = tables.records.find((entry) => entry.name === name && entry.enabled);
  if (!layout) throw new Error("Unknown private record");
  return finishRecord(beginRecord(layout.opcode), tables, layout.fields, value);
}
