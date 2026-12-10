import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { startOwned } from "../scripts/owned-command.ts";
import selection from "../browser/gpu/stream.json" with { type: "json" };
import {
  GpuAsyncMember,
  GpuCallContext,
  GpuErrorScopeMember,
  GpuLabelTarget,
  GpuLoweringKind,
  GpuQueryAdapter,
  GpuResultSource,
  GpuWireType,
} from "../browser/gpu/wire-names.ts";
import {
  fields,
  list,
  record,
  text,
  uint,
  type CallLayout,
  type Field,
  type Lowering,
  type Result,
  type WireTables,
} from "./gpu-stream-model.ts";

const wireTypes: ReadonlySet<string> = new Set(Object.values(GpuWireType));
const packageRoot = resolve(import.meta.dir, "..");
const repoRoot = resolve(packageRoot, "../..");
const standardsBin = resolve(repoRoot, "node_modules/.bin/standards");
const schemaPath = "browser/gpu/upstream/webgpu.yml";
const licensePath = "browser/gpu/upstream/LICENSE";
const outputs: readonly [string, string, string] = [
  "browser/gpu/generated/tables.ts",
  "tests/fixtures/gpu/waffle_gpu_stream.h",
  "browser/display/generated/graphics-layout.ts",
];
const fixedInputs = [
  schemaPath,
  licensePath,
  "browser/gpu/upstream/webgpu.h",
  "browser/gpu/stream.json",
  "tooling/gpu-stream.ts",
  "tooling/gpu-stream-model.ts",
  "tooling/gpu-stream-layout.ts",
  "browser/gpu/metadata.ts",
  "browser/gpu/codec.ts",
  "browser/gpu/wire-names.ts",
  "tests/fixtures/gpu/expected.json",
  "tests/fixtures/gpu/enums.json",
  "tests/fixtures/gpu/scene-expected.json",
  "tests/fixtures/gpu/compute-expected.json",
  "tests/fixtures/gpu/bundle-query-expected.json",
  "tests/fixtures/gpu/copy-draw-expected.json",
  "tests/fixtures/gpu/label-expected.json",
  "tests/fixtures/gpu/async-expected.json",
];

export function sha256(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function named(value: unknown): Map<string, Record<string, unknown>> {
  return new Map(
    list(value).map((item) => {
      const entry = record(item);
      return [text(entry.name), entry];
    }),
  );
}

function unique(values: number[], retired: readonly number[], max: number): void {
  const seen = new Set(retired);
  if (seen.size !== retired.length || retired.some((value) => uint(value, max) === 0))
    throw new Error("Duplicate or padding retired value");
  for (const value of values) {
    if (uint(value, max) === 0 || seen.has(value))
      throw new Error(`Duplicate or retired value ${value}`);
    seen.add(value);
  }
}

function oneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return values.includes(value as T);
}

function ownKey<T extends object>(table: T, key: unknown): key is keyof T {
  return typeof key === "string" && Object.hasOwn(table, key);
}

function result(value: unknown): Result {
  const entry = record(value);
  if (entry.kind === "void") return { kind: "void" };
  if (entry.kind === "scalar") return { kind: "scalar", type: text(entry.type) };
  if (entry.kind !== "handle") throw new Error("Missing result kind");
  const source = entry.source;
  if (!oneOf(Object.values(GpuResultSource), source)) throw new Error("Bad handle source");
  return { kind: "handle", object: text(entry.object), source };
}

function labelContext(name: string) {
  if (name === "command_encoder.set_label") return GpuCallContext.encoder;
  return name === "render_pass_encoder.set_label" ? GpuCallContext.pass : GpuCallContext.top;
}

function returnType(method: Record<string, unknown>): string {
  if (method.callback) return "struct.future";
  return method.returns ? text(record(method.returns).type) : "void";
}

type LoweringParser<L extends Lowering> = (entry: Record<string, unknown>) => L | undefined;
type SpanLowering = Extract<Lowering, { span: unknown }>;
/** The lowering whose kind is exactly `K`, narrowing variants that share several kinds. */
type LoweringOf<K extends Lowering["kind"]> = Lowering & { kind: K };

const labelTargets = Object.values(GpuLabelTarget);
const queryAdapters = Object.values(GpuQueryAdapter);
const asyncMembers = Object.values(GpuAsyncMember);
const errorScopeMembers = Object.values(GpuErrorScopeMember);

/** An upload lowering replaces the pinned C `data` pointer and its size argument with one span. */
function uploadLowering<K extends SpanLowering["kind"]>(
  kind: K,
  member: string,
  size: SpanLowering["span"]["size"],
): LoweringParser<LoweringOf<K>> {
  return (entry) => {
    const span = record(entry.span);
    if (span.pointer !== "data" || span.size !== size || entry.member !== member) return undefined;
    return { kind, member, span: { pointer: "data", size } };
  };
}

/** One parser per named lowering; each returns a fresh value or undefined when the entry is invalid. */
const loweringParsers: { [K in Lowering["kind"]]: LoweringParser<LoweringOf<K>> } = {
  [GpuLoweringKind.method]: (entry) => ({
    kind: GpuLoweringKind.method,
    member: text(entry.member),
  }),
  [GpuLoweringKind.descriptorMethod]: (entry) => ({
    kind: GpuLoweringKind.descriptorMethod,
    member: text(entry.member),
    descriptor: text(entry.descriptor),
  }),
  [GpuLoweringKind.writeBuffer]: uploadLowering(GpuLoweringKind.writeBuffer, "writeBuffer", "size"),
  [GpuLoweringKind.writeTexture]: uploadLowering(
    GpuLoweringKind.writeTexture,
    "writeTexture",
    "data_size",
  ),
  [GpuLoweringKind.setImmediates]: uploadLowering(
    GpuLoweringKind.setImmediates,
    "setImmediates",
    "size",
  ),
  [GpuLoweringKind.label]: ({ target }) =>
    oneOf(labelTargets, target) ? { kind: GpuLoweringKind.label, target } : undefined,
  [GpuLoweringKind.query]: ({ adapter }) =>
    oneOf(queryAdapters, adapter) ? { kind: GpuLoweringKind.query, adapter } : undefined,
  [GpuLoweringKind.async]: ({ member }) =>
    oneOf(asyncMembers, member) ? { kind: GpuLoweringKind.async, member } : undefined,
  [GpuLoweringKind.errorScope]: ({ member }) =>
    oneOf(errorScopeMembers, member) ? { kind: GpuLoweringKind.errorScope, member } : undefined,
  [GpuLoweringKind.property]: ({ member }) =>
    member === "queue" ? { kind: GpuLoweringKind.property, member } : undefined,
  [GpuLoweringKind.requestAdapter]: ({ descriptor }) =>
    descriptor === "adapter-options"
      ? { kind: GpuLoweringKind.requestAdapter, descriptor }
      : undefined,
  [GpuLoweringKind.requestDevice]: ({ descriptor }) =>
    descriptor === "device-descriptor"
      ? { kind: GpuLoweringKind.requestDevice, descriptor }
      : undefined,
  [GpuLoweringKind.surfaceCreate]: ({ descriptor }) =>
    descriptor === "waffle-surface"
      ? { kind: GpuLoweringKind.surfaceCreate, descriptor }
      : undefined,
  [GpuLoweringKind.surfaceConfigure]: ({ descriptor }) =>
    descriptor === "stable-frame"
      ? { kind: GpuLoweringKind.surfaceConfigure, descriptor }
      : undefined,
  [GpuLoweringKind.surfaceAcquire]: ({ output }) =>
    output === "surface_texture" ? { kind: GpuLoweringKind.surfaceAcquire, output } : undefined,
  [GpuLoweringKind.surfacePresent]: ({ result }) =>
    result === "enum.status" ? { kind: GpuLoweringKind.surfacePresent, result } : undefined,
  [GpuLoweringKind.shaderModule]: ({ descriptor }) =>
    descriptor === "wgsl-chain" ? { kind: GpuLoweringKind.shaderModule, descriptor } : undefined,
  [GpuLoweringKind.renderPipeline]: ({ descriptor }) =>
    descriptor === "auto-layout" ? { kind: GpuLoweringKind.renderPipeline, descriptor } : undefined,
};

function lowering(value: unknown): Lowering {
  const entry = record(value);
  const parsed = ownKey(loweringParsers, entry.kind)
    ? loweringParsers[entry.kind](entry)
    : undefined;
  if (!parsed) throw new Error("Missing or unknown named lowering");
  return parsed;
}

function field(name: string, type: string): Field {
  return { name, type, optional: false };
}

function checkResult(
  chosen: Result,
  method: Record<string, unknown>,
  callbacks: Map<string, Record<string, unknown>>,
): void {
  if (chosen.kind === "handle" && chosen.source === GpuResultSource.output) {
    const args = fields(method.args);
    if (!args.some((arg) => arg.type === "struct.surface_texture"))
      throw new Error("Missing surface output");
    return;
  }
  if (typeof method.callback === "string")
    return checkCallbackResult(chosen, method.callback, callbacks);
  if (!method.returns && chosen.kind === "void") return;
  const returned = record(method.returns);
  if (
    chosen.kind === "handle" &&
    chosen.source === GpuResultSource.return &&
    returned.type === `object.${chosen.object}`
  )
    return;
  if (chosen.kind === "scalar" && returned.type === chosen.type) return;
  throw new Error("Undeclared C return");
}

/** A callback-delivered result must be the handle the pinned callback passes, or nothing. */
function checkCallbackResult(
  chosen: Result,
  name: string,
  callbacks: Map<string, Record<string, unknown>>,
): void {
  const callback = callbacks.get(name.replace("callback.", ""));
  if (!callback) throw new Error("Unknown callback");
  const object = fields(callback.args).find((arg) => arg.type.startsWith("object."));
  if (!object && chosen.kind === "void") return;
  if (
    chosen.kind === "handle" &&
    chosen.source === GpuResultSource.callback &&
    object?.type === `object.${chosen.object}`
  )
    return;
  throw new Error("Callback result mismatch");
}

function compileCall(
  value: unknown,
  objects: Map<string, Record<string, unknown>>,
  callbacks: Map<string, Record<string, unknown>>,
  outputs: Record<string, unknown>,
): CallLayout {
  const entry = record(value);
  const name = text(entry.name);
  const receiver = text(entry.receiver);
  const method = named(objects.get(receiver)?.methods).get(name.slice(receiver.length + 1));
  if (!method || !name.startsWith(`${receiver}.`)) throw new Error(`Missing YAML call ${name}`);
  const chosen = result(entry.result);
  checkResult(chosen, method, callbacks);
  const cReturn = returnType(method);
  if (entry.cReturn !== cReturn) throw new Error("Undeclared C return type");
  const callback = callbackLayout(entry.callback, method.callback);
  const token = entry.token === null ? null : text(entry.token);
  if (
    (method.callback ||
      chosen.kind === "scalar" ||
      (chosen.kind === "handle" && chosen.source === GpuResultSource.output)) &&
    !token
  )
    throw new Error(`Missing reply/token for ${name}`);
  const omitted = list(entry.omitted).map(text);
  if (method.callback && !omitted.includes("callback_info"))
    throw new Error("Callback pointers must be omitted");
  const context = entry.context;
  if (!oneOf(Object.values(GpuCallContext), context)) throw new Error("Bad call context");
  let prefix: Field[] =
    chosen.kind === "handle" ? [field("result", `object.${chosen.object}`)] : [];
  if (token) prefix = prefix.concat([field("token", GpuWireType.token)]);
  if (context === GpuCallContext.top)
    prefix = prefix.concat([field("receiver", `object.${receiver}`)]);
  const args = method.args ? fields(method.args) : [];
  const adapter = lowering(entry.lowering);
  if (
    adapter.kind === GpuLoweringKind.descriptorMethod &&
    !args.some((arg) => arg.name === "descriptor" && arg.type === `struct.${adapter.descriptor}`)
  )
    throw new Error("Descriptor lowering must match the pinned C argument");
  if (adapter.kind === GpuLoweringKind.label) validateLabel(name, context, adapter, args);
  const output = queryOutput(entry, method, adapter, outputs, callbacks);
  const input =
    chosen.kind === "handle" && chosen.source === GpuResultSource.output
      ? []
      : spanArguments(args, adapter).filter(
          (arg) => !output?.fields.some((out) => out.name === arg.name),
        );
  return {
    opcode: uint(entry.opcode, 0xfff),
    name,
    receiver,
    context,
    result: chosen,
    cReturn,
    callback,
    token,
    lowering: adapter,
    omitted,
    fields: prefix.concat(input),
    ...(output ? { output } : {}),
  };
}

function queryOutput(
  entry: Record<string, unknown>,
  method: Record<string, unknown>,
  adapter: Lowering,
  outputs: Record<string, unknown>,
  callbacks: Map<string, Record<string, unknown>>,
): CallLayout["output"] {
  const mutable = (method.args ? list(method.args).map(record) : []).filter(
    (arg) => arg.pointer === "mutable",
  );
  if (adapter.kind === GpuLoweringKind.async) {
    const callback = record(entry.callback);
    const source = callbacks.get(text(method.callback).slice(9));
    const signature = list(source?.args).map((arg) => {
      const value = record(arg);
      return { name: text(value.name), type: text(value.type), pointer: value.pointer ?? null };
    });
    if (JSON.stringify(callback.args) !== JSON.stringify(signature))
      throw new Error("Callback signature drift");
  }
  if (adapter.kind !== GpuLoweringKind.query) {
    if (mutable.length && adapter.kind !== GpuLoweringKind.surfaceAcquire)
      throw new Error("Undeclared mutable output");
    return undefined;
  }
  const rule = record(outputs[text(entry.name)]);
  const declared = fields(rule.fields);
  const expected = mutable.map((arg) => field(text(arg.name), text(arg.type)));
  if (method.returns) expected.unshift(field("returned", text(record(method.returns).type)));
  if (
    rule.adapter !== adapter.adapter ||
    rule.reply !== entry.token ||
    rule.payload !== `query_${entry.opcode}` ||
    JSON.stringify(declared) !== JSON.stringify(expected)
  )
    throw new Error("Mutable output/C return contract mismatch");
  if (!entry.token) throw new Error("Missing output token");
  return { adapter: adapter.adapter, payload: text(rule.payload), fields: declared };
}

function validateLabel(
  name: string,
  context: CallLayout["context"],
  adapter: Extract<Lowering, { kind: typeof GpuLoweringKind.label }>,
  args: Field[],
): void {
  const expectedContext = labelContext(name);
  if (
    !name.endsWith(".set_label") ||
    context !== expectedContext ||
    adapter.target !==
      (name === "surface.set_label" ? GpuLabelTarget.surfaceReference : GpuLabelTarget.native) ||
    JSON.stringify(args) !== JSON.stringify([field("label", GpuWireType.stringWithDefaultEmpty)])
  )
    throw new Error("Label lowering must preserve required YAML label and receiver context");
}

function spanArguments(args: Field[], adapter: Lowering): Field[] {
  if (!("span" in adapter)) return args;
  const index = args.findIndex((arg) => arg.name === adapter.span.pointer);
  const pointer = args[index];
  const size = args[index + 1];
  if (
    pointer?.type !== "c_void_data_ptr" ||
    size?.name !== adapter.span.size ||
    size.type !== GpuWireType.usize
  )
    throw new Error("Upload span must replace the pinned C data pointer and size pair");
  return args
    .slice(0, index)
    .concat([field(pointer.name, GpuWireType.bytes)], args.slice(index + 2));
}

function callbackLayout(value: unknown, expected: unknown): CallLayout["callback"] {
  if (expected === undefined && value === null) return null;
  const callback = record(value);
  if (
    callback.type !== expected ||
    callback.future !== "token-as-future-id" ||
    callback.delivery !== "guest-local-completion-pump"
  )
    throw new Error("Invalid callback lowering");
  const omitted = list(callback.omitted).map(text);
  if (omitted.join(",") !== "next_in_chain,mode,callback,userdata1,userdata2")
    throw new Error("Callback-info fields must remain guest-local");
  return {
    type: text(callback.type),
    future: callback.future,
    delivery: callback.delivery,
    omitted,
  };
}

function combinedFlags(value: unknown, previous: Record<string, number>): number {
  const bits = list(value)
    .map(text)
    .reduce((bits, name) => {
      const number = previous[name];
      if (number === undefined) throw new Error(`Unknown flag combination member ${name}`);
      return bits | BigInt(number);
    }, 0n);
  return uint(Number(bits));
}

function enumValues(value: Record<string, unknown>, bitflag: boolean): Record<string, number> {
  const values: Record<string, number> = {};
  for (const [index, item] of list(value.entries).entries()) {
    if (item === null) continue;
    const entry = record(item);
    if (entry.value !== undefined)
      throw new Error("Unexpected explicit enum value; inspect upstream generator");
    const ordinal = bitflag && index > 0 ? 2 ** (index - 1) : index;
    const number =
      entry.value_combination === undefined
        ? ordinal
        : combinedFlags(entry.value_combination, values);
    values[text(entry.name)] = uint(number);
  }
  return values;
}

function collectType(
  type: string,
  tables: WireTables,
  upstream: Map<string, Record<string, unknown>>,
  enums: Map<string, Record<string, unknown>>,
  bitflags: Map<string, Record<string, unknown>>,
  omitted: Record<string, unknown>,
): void {
  if (type.startsWith("array<"))
    return collectType(type.slice(6, -1), tables, upstream, enums, bitflags, omitted);
  if (type.startsWith("enum.") || type.startsWith("bitflag.")) {
    const name = type.slice(type.indexOf(".") + 1);
    const source = (type.startsWith("enum.") ? enums : bitflags).get(name);
    if (!source) throw new Error(`Unknown enum ${type}`);
    tables.enums[type] = enumValues(source, type.startsWith("bitflag."));
    return;
  }
  if (type.startsWith("object.")) return;
  if (!type.startsWith("struct.")) {
    if (!wireTypes.has(type)) throw new Error(`Unsupported wire type ${type}`);
    return;
  }
  collectStruct(type.slice(7), tables, upstream, enums, bitflags, omitted);
}

function collectStruct(
  name: string,
  tables: WireTables,
  upstream: Map<string, Record<string, unknown>>,
  enums: Map<string, Record<string, unknown>>,
  bitflags: Map<string, Record<string, unknown>>,
  omitted: Record<string, unknown>,
): void {
  if (tables.structs[name]) return;
  const source = upstream.get(name);
  if (!source) throw new Error(`Unknown struct ${name}`);
  const excluded = omitted[name] === undefined ? [] : list(omitted[name]).map(text);
  const members = fields(source.members).filter((member) => !excluded.includes(member.name));
  const chain =
    source.type === "extensible" || source.type === "extensible_callback_arg"
      ? [field("next_in_chain", `chain.${name}`)]
      : [];
  tables.structs[name] = { fields: chain.concat(members) };
  for (const member of members)
    collectType(member.type, tables, upstream, enums, bitflags, omitted);
  for (const extension of tables.chains[name] ?? [])
    collectStruct(extension.struct, tables, upstream, enums, bitflags, omitted);
}

/** Accepts untyped selection/YAML so generator-failure tests exercise the same boundary as the CLI. */
export function compileSchema(yaml: unknown, input: unknown): WireTables {
  const source = record(yaml);
  const selected = record(input);
  validateArena(record(selected.payloadArena));
  const calls = list(selected.calls).map((entry) =>
    compileCall(entry, named(source.objects), named(source.callbacks), record(selected.cOutput)),
  );
  const records = list(selected.records).map((value) => {
    const entry = record(value);
    const opcode = uint(entry.opcode, 0x1fff);
    if (opcode < 0x1000) throw new Error("Waffle record outside reserved range");
    return {
      name: text(entry.name),
      opcode,
      enabled: entry.enabled === true,
      fields: fields(entry.fields),
    };
  });
  unique(
    calls.map((call) => call.opcode).concat(records.map((entry) => entry.opcode)),
    list(selected.retiredOpcodes).map((value) => uint(value, 0x1fff)),
    0x1fff,
  );
  const completions = list(selected.completions).map((value) => {
    const entry = record(value);
    return { name: text(entry.name), kind: uint(entry.kind, 0xffff), fields: fields(entry.fields) };
  });
  unique(
    completions.map((entry) => entry.kind),
    list(selected.retiredCompletions).map((value) => uint(value, 0xffff)),
    0xffff,
  );
  const chains = Object.fromEntries(
    Object.entries(record(selected.chains)).map(([name, value]) => [
      name,
      list(value).map((item) => {
        const entry = record(item);
        return { sType: uint(entry.sType), struct: text(entry.struct) };
      }),
    ]),
  );
  const tables: WireTables = {
    root: { object: "instance", id: 1, generation: 1 },
    calls,
    structs: {},
    enums: {},
    browserEnums: {},
    chains,
    completions,
    records,
  };
  if (JSON.stringify(selected.root) !== JSON.stringify(tables.root))
    throw new Error("Changed reserved instance root");
  const structs = named(source.structs);
  structs.set("surface_source_waffle", {
    name: "surface_source_waffle",
    members: [field("surface_id", GpuWireType.uint32)],
  });
  structs.set("write_range", {
    members: [field("offset", GpuWireType.uint64), field("data", GpuWireType.bytes)],
  });
  for (const call of calls) {
    if (call.output) structs.set(call.output.payload, { members: call.output.fields });
  }
  const enumSource = named(source.enums);
  const bitflags = named(source.bitflags);
  const omitted = record(selected.omit);
  const allFields = calls
    .flatMap((call) => call.fields)
    .concat(
      completions.flatMap((entry) => entry.fields),
      records.flatMap((entry) => entry.fields),
      calls.flatMap((entry) =>
        entry.output ? [field("payload", `struct.${entry.output.payload}`)] : [],
      ),
      calls.some((call) => call.lowering.kind === GpuLoweringKind.async)
        ? [field("compilation", "struct.compilation_info")]
        : [],
    );
  for (const member of allFields)
    collectType(member.type, tables, structs, enumSource, bitflags, omitted);
  tables.enums["enum.s_type"] = enumValues(record(enumSource.get("s_type")), false);
  const output = record(record(selected.cOutput)["surface.get_current_texture"]);
  const outputFields = fields(record(structs.get("surface_texture")).members).map(
    (member) => member.name,
  );
  if (
    output.type !== "struct.surface_texture" ||
    JSON.stringify(output.fields) !== JSON.stringify(outputFields)
  )
    throw new Error("Surface output layout mismatch");
  validateSelection(tables, selected);
  return tables;
}

function validateArena(layout: Record<string, unknown>): void {
  const expected = {
    byteLength: 1048576,
    headerBytes: 64,
    slots: 64,
    slotBytes: 32,
    directoryOffset: 64,
    dataOffset: 2112,
    dataBytes: 1046464,
    terminalOffset: 0,
    stateOffset: 0,
    offsetOffset: 8,
    lengthOffset: 12,
    free: 0,
    ready: 1,
    reading: 2,
    consumed: 3,
  };
  if (JSON.stringify(layout) !== JSON.stringify(expected))
    throw new Error("Changed fixed payload arena contract");
}

function validateSelection(tables: WireTables, selected: Record<string, unknown>): void {
  validateLedger(
    tables.calls
      .map((entry) => [entry.name, entry.opcode] as const)
      .concat(tables.records.map((entry) => [entry.name, entry.opcode] as const)),
    selected.opcodeLedger,
    selected.retiredOpcodes,
  );
  validateLedger(
    tables.completions.map((entry) => [entry.name, entry.kind] as const),
    selected.completionLedger,
    selected.retiredCompletions,
  );
  validateDictionaries(tables, selected);
  const objectKinds = Object.values(record(selected.objectKinds)).map((value) => uint(value));
  unique(objectKinds, [], 0xffffffff);
  if (
    JSON.stringify(tables.chains.shader_module_descriptor) !==
      JSON.stringify([{ sType: 2, struct: "shader_source_WGSL" }]) ||
    JSON.stringify(tables.chains.surface_descriptor) !==
      JSON.stringify([{ sType: 4096, struct: "surface_source_waffle" }])
  )
    throw new Error("Changed reserved triangle chain layout");
  const descriptors = record(selected.descriptors);
  for (const call of tables.calls) {
    if ("descriptor" in call.lowering && !descriptors[call.lowering.descriptor])
      throw new Error("Missing descriptor adapter");
    if (call.token && !tables.completions.some((entry) => entry.name === call.token))
      throw new Error("Missing completion");
  }
  const maps = record(selected.browserEnums);
  for (const [name, value] of Object.entries(maps)) {
    if (!tables.enums[name]) throw new Error(`Unreachable enum map ${name}`);
    tables.browserEnums[name] = browserMap(value, tables.enums[name]);
  }
  for (const name of Object.keys(tables.enums)) {
    if (!tables.browserEnums[name]) throw new Error(`Missing explicit enum lowering ${name}`);
  }
  const reserved = ["release", "encode", "render-bundle", "buffer-unmap-writes", "chunk"];
  for (const [index, name] of reserved.entries()) {
    if (!tables.records.some((entry) => entry.name === name && entry.opcode === 0x1000 + index))
      throw new Error("Changed reserved Waffle opcode");
  }
  const names = tables.calls
    .map((call) => call.name)
    .concat(tables.records.map((entry) => entry.name));
  if (new Set(names).size !== names.length) throw new Error("Duplicate call/record name");
}

function validateLedger(
  active: readonly (readonly [string, number])[],
  value: unknown,
  retired: unknown,
): void {
  const ledger = record(value);
  const retiredValues = list(retired).map((entry) => uint(entry, 0xffff));
  for (const [name, number] of active) {
    if (ledger[name] !== number) throw new Error(`Opcode assignment changed or missing: ${name}`);
  }
  const assignments = Object.values(ledger).map((entry) => uint(entry, 0xffff));
  if (new Set(assignments).size !== assignments.length) throw new Error("Reused ledger assignment");
  for (const [name, number] of Object.entries(ledger)) {
    if (!active.some((entry) => entry[0] === name) && !retiredValues.includes(uint(number)))
      throw new Error(`Removed value must remain retired: ${name}`);
  }
}

function validateDictionaries(tables: WireTables, selected: Record<string, unknown>): void {
  const dictionaries = record(selected.dictionaryMembers);
  for (const [name, layout] of Object.entries(tables.structs)) {
    const members = record(dictionaries[name]);
    if (Object.keys(members).length !== layout.fields.length)
      throw new Error(`Incomplete dictionary ${name}`);
    for (const member of layout.fields) validateDictionaryMember(members, member);
  }
  const routes = record(selected.events);
  const omit = record(selected.omit);
  for (const [name, members] of Object.entries(omit))
    validateOmissions(name, members, routes, tables);
}

function validateDictionaryMember(members: Record<string, unknown>, field: Field): void {
  const target = members[field.name];
  if (target !== null && typeof target !== "string")
    throw new Error(`Missing dictionary member ${field.name}`);
}

function validateOmissions(
  name: string,
  members: unknown,
  routes: Record<string, unknown>,
  tables: WireTables,
): void {
  for (const member of list(members).map(text)) {
    if (!tables.completions.some((entry) => entry.name === routes[`${name}.${member}`]))
      throw new Error("Omitted callback needs an event route");
  }
}

function browserMap(
  value: unknown,
  enums: Record<string, number>,
): Record<string, string | number | null> {
  const map = record(value);
  for (const [name, entry] of Object.entries(map)) {
    if (
      !(name in enums) ||
      !(entry === null || typeof entry === "string" || typeof entry === "number")
    )
      throw new Error("Invalid enum lowering");
  }
  if (Object.keys(map).length !== Object.keys(enums).length)
    throw new Error("Incomplete enum lowering");
  return map as Record<string, string | number | null>;
}

function macro(name: string): string {
  return name.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase();
}

const eightByteTypes: readonly string[] = [
  GpuWireType.handle,
  GpuWireType.token,
  GpuWireType.uint64,
  GpuWireType.usize,
  GpuWireType.float64,
  GpuWireType.float64Supertype,
];
const fourByteTypes: readonly string[] = [
  GpuWireType.uint32,
  GpuWireType.int32,
  GpuWireType.bool,
  GpuWireType.float32,
  GpuWireType.nullableFloat32,
];

function fixedSize(type: string): number | null {
  if (type === GpuWireType.uint16) return 2;
  if (type.startsWith("object.") || type.startsWith("bitflag.") || eightByteTypes.includes(type))
    return 8;
  if (type.startsWith("enum.") || fourByteTypes.includes(type)) return 4;
  return null;
}

function fieldAlignment(size: number | null, member: Field): number {
  if (size === 2) return 2;
  return size === 8 && !member.type.startsWith("object.") && member.type !== GpuWireType.handle
    ? 8
    : 4;
}

/** Wire offset of each member, or null once a variable-length member precedes it. */
function fieldOffsets(members: readonly Field[], start: number): (number | null)[] {
  let offset: number | null = start;
  return members.map((member) => {
    const size = fixedSize(member.type);
    const align = fieldAlignment(size, member);
    if (offset !== null) offset = Math.ceil(offset / align) * align;
    const at = offset;
    offset = offset !== null && size !== null ? offset + size : null;
    return at;
  });
}

function cFields(name: string, members: readonly Field[], start = 0): string[] {
  const offsets = fieldOffsets(members, start);
  const lines = [
    `/* ${name}: wire order; *_OFFSET is present only before variable-length data. */`,
  ];
  for (const [index, member] of members.entries()) {
    const prefix = `WAFFLE_GPU_${macro(name)}_${macro(member.name)}`;
    const offset = offsets[index];
    lines.push(
      `#define ${prefix}_INDEX ${index}u /* ${member.type}${member.optional ? "; optional" : ""} */`,
    );
    if (offset !== null && offset !== undefined) lines.push(`#define ${prefix}_OFFSET ${offset}u`);
  }
  return lines;
}

/** Byte width of each scalar type named in stream.json `encoding` header lists. */
const encodingWidths: Readonly<Record<string, number>> = { u16: 2, u32: 4, i32: 4 };

/** Size and member offsets of an `encoding` list such as `["u16 opcode", "u32 length"]`. */
function encodedLayout(entries: readonly string[]): { bytes: number; at(name: string): number } {
  const offsets = new Map<string, number>();
  let bytes = 0;
  for (const entry of entries) {
    const [type = "", name] = entry.split(" ");
    const width = encodingWidths[type];
    if (width === undefined || name === undefined)
      throw new Error(`Unknown encoding member ${entry}`);
    offsets.set(name, bytes);
    bytes += width;
  }
  return {
    bytes,
    at(name: string): number {
      const offset = offsets.get(name);
      if (offset === undefined) throw new Error(`Missing encoding member ${name}`);
      return offset;
    },
  };
}

const commandHeader = encodedLayout(selection.encoding.commandHeader);
const completionHeader = encodedLayout(selection.encoding.completionHeader);
/** Record framing read from stream.json `encoding`, shared by every generated output. */
const recordFraming = {
  commandHeaderBytes: commandHeader.bytes,
  completionHeaderBytes: completionHeader.bytes,
  flagsOffset: commandHeader.at("flags"),
  lengthOffset: commandHeader.at("length"),
  handleBytes: encodedLayout(selection.encoding.handle).bytes,
  tokenBytes: encodedLayout(selection.encoding.token).bytes,
  recordAlign: selection.encoding.recordAlignment,
};
// Rings read flags and length from either record kind at the same offsets.
if (
  completionHeader.at("flags") !== recordFraming.flagsOffset ||
  completionHeader.at("length") !== recordFraming.lengthOffset
)
  throw new Error("Command and completion headers disagree on flags or length");
/** Chunk header flags, as stream.json `encoding.chunk` describes them in prose. */
const chunkFlags = { more: 1, final: 2 } as const;

/** Flat generated constants: bundlers rename top-level bindings, never property names. */
function recordConstants(tables: WireTables): [string, number][] {
  const chunk = tables.records.find((entry) => entry.name === "chunk");
  if (!chunk) throw new Error("Missing chunk record");
  const offsets = fieldOffsets(chunk.fields, recordFraming.commandHeaderBytes);
  const at = (name: string): number => {
    const offset = offsets[chunk.fields.findIndex((member) => member.name === name)];
    if (offset === null || offset === undefined) throw new Error(`Unplaced chunk field ${name}`);
    return offset;
  };
  return [
    ["GPU_COMMAND_HEADER_BYTES", recordFraming.commandHeaderBytes],
    ["GPU_COMPLETION_HEADER_BYTES", recordFraming.completionHeaderBytes],
    ["GPU_RECORD_FLAGS_OFFSET", recordFraming.flagsOffset],
    ["GPU_RECORD_LENGTH_OFFSET", recordFraming.lengthOffset],
    ["GPU_RECORD_ALIGN", recordFraming.recordAlign],
    ["GPU_HANDLE_BYTES", recordFraming.handleBytes],
    ["GPU_CHUNK_OPCODE", chunk.opcode],
    ["GPU_CHUNK_MORE", chunkFlags.more],
    ["GPU_CHUNK_FINAL", chunkFlags.final],
    ["GPU_CHUNK_LOGICAL_LENGTH_OFFSET", at("logical_length")],
    ["GPU_CHUNK_OFFSET_OFFSET", at("offset")],
    ["GPU_CHUNK_PAYLOAD_LENGTH_OFFSET", at("payload_length")],
    ["GPU_CHUNK_RESERVED_OFFSET", at("reserved")],
    ["GPU_CHUNK_PAYLOAD_OFFSET", at("payload")],
  ];
}

function cHeader(
  tables: WireTables,
  hashes: Record<string, string>,
  objectKinds: Record<string, unknown>,
  payload: Record<string, unknown>,
): string {
  const constants = tables.calls
    .map((entry) => `#define WAFFLE_GPU_OP_${macro(entry.name)} ${entry.opcode}u`)
    .concat(
      tables.records.map((entry) => `#define WAFFLE_GPU_OP_${macro(entry.name)} ${entry.opcode}u`),
      tables.completions.map(
        (entry) => `#define WAFFLE_GPU_REPLY_${macro(entry.name)} ${entry.kind}u`,
      ),
    );
  const arena = Object.entries(payload).map(
    ([name, value]) => `#define WAFFLE_GPU_PAYLOAD_${macro(name)} ${uint(value)}u`,
  );
  const objects = Object.entries(objectKinds).map(
    ([name, number]) => `#define WAFFLE_GPU_OBJECT_${macro(name)} ${uint(number)}u`,
  );
  const values = Object.entries(tables.enums).flatMap(([name, entries]) =>
    Object.entries(entries).map(
      ([entry, number]) => `#define WAFFLE_GPU_${macro(name)}_${macro(entry)} UINT64_C(${number})`,
    ),
  );
  const layouts = tables.calls
    .flatMap((call) =>
      [
        `/* C return: ${call.cReturn}; receiver: ${call.receiver}, ${call.context}; callback future stays guest-local. */`,
      ].concat(cFields(call.name, call.fields, recordFraming.commandHeaderBytes)),
    )
    .concat(
      Object.entries(tables.structs).flatMap(([name, value]) => cFields(name, value.fields)),
      tables.completions.flatMap((entry) =>
        cFields(`reply_${entry.name}`, entry.fields, recordFraming.completionHeaderBytes),
      ),
      tables.records.flatMap((entry) =>
        cFields(entry.name, entry.fields, recordFraming.commandHeaderBytes),
      ),
    );
  return `/* Generated by tooling/gpu-stream.ts. Do not edit.\n * YAML: BSD-3-Clause, webgpu-native/webgpu-headers a1dc77409bb2b8bd80540cbf4b8db219e123e909.\n * Wire layouts, not C ABI struct layouts. Include alongside <webgpu/webgpu.h>.\n * Input digest: ${sha256(JSON.stringify(hashes))}\n */\n#ifndef WAFFLE_GPU_STREAM_H\n#define WAFFLE_GPU_STREAM_H\n#include <stddef.h>\n#include <stdint.h>\n#include <string.h>\n#define WAFFLE_GPU_ROOT_ID 1u\n#define WAFFLE_GPU_ROOT_GENERATION 1u\n#define WAFFLE_GPU_SURFACE_SOURCE_WAFFLE 4096u\n#define WAFFLE_GPU_COMMAND_HEADER_SIZE ${recordFraming.commandHeaderBytes}u\n#define WAFFLE_GPU_COMPLETION_HEADER_SIZE ${recordFraming.completionHeaderBytes}u\n#define WAFFLE_GPU_TOKEN_SIZE ${recordFraming.tokenBytes}u\n${constants.concat(objects, arena).join("\n")}\n${values.join("\n")}\n${layouts.join("\n")}\n${cWriter}\n#endif\n`;
}

const cWriter = `/* Cursors avoid native padding, alignment and endianness assumptions. */
typedef struct WaffleGpuWriter { uint8_t *data; size_t capacity, offset; int error; } WaffleGpuWriter;
static inline void waffle_gpu_u8(WaffleGpuWriter *w, uint8_t v) {
    if (w->error || w->offset >= w->capacity) { w->error = 1; return; }
    w->data[w->offset++] = v;
}
static inline void waffle_gpu_align(WaffleGpuWriter *w, size_t alignment) {
    while (!w->error && w->offset % alignment) waffle_gpu_u8(w, 0);
}
static inline void waffle_gpu_u32(WaffleGpuWriter *w, uint32_t v) {
    waffle_gpu_align(w, 4);
    for (unsigned i = 0; i < 4; ++i) waffle_gpu_u8(w, (uint8_t)(v >> (8 * i)));
}
static inline void waffle_gpu_u16(WaffleGpuWriter *w, uint16_t v) {
    waffle_gpu_align(w, 2);
    for (unsigned i = 0; i < 2; ++i) waffle_gpu_u8(w, (uint8_t)(v >> (8 * i)));
}
static inline void waffle_gpu_u64(WaffleGpuWriter *w, uint64_t v) {
    waffle_gpu_align(w, 8);
    for (unsigned i = 0; i < 8; ++i) waffle_gpu_u8(w, (uint8_t)(v >> (8 * i)));
}
#define WAFFLE_GPU_WHOLE_MAP_SIZE UINT64_MAX
static inline uint64_t waffle_gpu_map_size(size_t size) {
    return size == SIZE_MAX ? WAFFLE_GPU_WHOLE_MAP_SIZE : (uint64_t)size;
}
static inline void waffle_gpu_f64(WaffleGpuWriter *w, double v) {
    uint64_t bits; memcpy(&bits, &v, sizeof(bits)); waffle_gpu_u64(w, bits);
}
static inline void waffle_gpu_f32(WaffleGpuWriter *w, float v) {
    uint32_t bits; memcpy(&bits, &v, sizeof(bits)); waffle_gpu_u32(w, bits);
}
static inline void waffle_gpu_handle(WaffleGpuWriter *w, uint32_t id, uint32_t generation) {
    waffle_gpu_u32(w, id); waffle_gpu_u32(w, generation);
}
static inline void waffle_gpu_token(WaffleGpuWriter *w, uint32_t token) {
    waffle_gpu_u32(w, token); waffle_gpu_u32(w, 0);
}
static inline void waffle_gpu_string(WaffleGpuWriter *w, const char *bytes, uint32_t length) {
    waffle_gpu_u32(w, bytes ? length : UINT32_MAX);
    if (!bytes) return;
    for (uint32_t i = 0; !w->error && i < length; ++i) waffle_gpu_u8(w, (uint8_t)bytes[i]);
    waffle_gpu_align(w, 4);
}
static inline size_t waffle_gpu_begin(WaffleGpuWriter *w, uint16_t opcode) {
    waffle_gpu_align(w, 8);
    size_t start = w->offset;
    waffle_gpu_u32(w, opcode); waffle_gpu_u32(w, 0); return start;
}
static inline void waffle_gpu_end(WaffleGpuWriter *w, size_t start) {
    waffle_gpu_align(w, 8);
    if (w->error || start > w->offset || w->offset - start > UINT32_MAX || w->offset - start < 8) { w->error = 1; return; }
    uint32_t length = (uint32_t)(w->offset - start);
    for (unsigned i = 0; i < 4; ++i) w->data[start + 4 + i] = (uint8_t)(length >> (8 * i));
}`;

function sharedFieldSource(tables: WireTables): Map<string, string> {
  const counts = new Map<string, number>();
  const layouts = tables.calls
    .map((call) => call.fields)
    .concat(
      Object.values(tables.structs).map((entry) => entry.fields),
      tables.completions.map((entry) => entry.fields),
      tables.records.map((entry) => entry.fields),
    );
  for (const members of layouts) {
    if (members.length < 2) continue;
    const key = JSON.stringify(members);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const shared = new Map<string, string>();
  for (const [key, count] of counts) {
    if (count > 1) shared.set(key, `gpuFields${shared.size}`);
  }
  return shared;
}

function tableSource(tables: WireTables): string {
  const shared = sharedFieldSource(tables);
  const declarations = Array.from(
    shared,
    ([value, name]) => `const ${name}: Field[] = ${value};`,
  ).join("\n");
  const browserEnums = Object.entries(tables.browserEnums)
    .map(([name, entries]) => {
      const native = JSON.stringify(entries) === JSON.stringify(tables.enums[name]);
      return `${JSON.stringify(name)}: ${native ? `gpuEnums[${JSON.stringify(name)}]` : JSON.stringify(entries)}`;
    })
    .join(",\n");
  const body = JSON.stringify(
    { ...tables, enums: {}, browserEnums: {} },
    (key, value: unknown) => {
      if (key !== "fields") return value;
      return shared.get(JSON.stringify(value)) ?? value;
    },
    2,
  )
    .replace(/"(gpuFields[0-9]+)"/g, "$1")
    .replace('"enums": {}', '"enums": gpuEnums')
    .replace('"browserEnums": {}', `"browserEnums": {${browserEnums}}`);
  return `const gpuEnums = ${JSON.stringify(tables.enums, null, 2)};\n${declarations}\nexport const gpuStream = ${body} satisfies WireTables;`;
}

interface GenerateOptions {
  /** Stops the config sync or a formatter launch; the caller's deadline covers every subprocess here. */
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

/** The oxfmt binary @shaulavo/standards pins, which `standards oxfmt` runs too. */
export function pinnedOxfmt(): string {
  const standardsPkg = createRequire(resolve(repoRoot, "package.json")).resolve(
    "@shaulavo/standards/package.json",
  );
  const oxfmtPkg = createRequire(standardsPkg).resolve("oxfmt/package.json");
  const { bin } = JSON.parse(readFileSync(oxfmtPkg, "utf8")) as {
    readonly bin?: Readonly<Record<string, string>>;
  };
  if (!bin?.oxfmt) throw new Error("could not resolve the oxfmt binary from @shaulavo/standards");
  return resolve(dirname(oxfmtPkg), bin.oxfmt);
}

/** Writes the root .oxfmtrc.json from standards.json, so formatting matches `standards oxfmt`. */
async function syncFormatterConfig(options: GenerateOptions): Promise<string> {
  const sync = await startOwned([standardsBin, "sync"], {
    ...options,
    cwd: repoRoot,
    output: "pipe",
    timeoutMs: 120_000,
  }).result;
  if (sync.stopped) throw new Error("standards sync stopped before writing .oxfmtrc.json");
  if (sync.exitCode !== 0) throw new Error(`standards sync failed: ${sync.stderr}`);
  return resolve(repoRoot, ".oxfmtrc.json");
}

async function formatOutput(
  path: string,
  raw: string,
  formatter: { readonly bin: string; readonly config: string },
  options: GenerateOptions,
): Promise<string> {
  const formatted = await startOwned(
    ["bun", formatter.bin, "-c", formatter.config, "--stdin-filepath", resolve(packageRoot, path)],
    { ...options, cwd: packageRoot, stdin: raw, output: "pipe", timeoutMs: 120_000 },
  ).result;
  if (formatted.stopped) throw new Error(`oxfmt stopped before formatting ${path}`);
  if (formatted.exitCode !== 0) throw new Error(formatted.stderr);
  return formatted.stdout;
}

/** @public Tool entry used by quality and focused tests, never imported by runtime entries. */
export async function generate(
  root = packageRoot,
  check = false,
  options: GenerateOptions = {},
): Promise<void> {
  const yamlBytes = await Bun.file(resolve(root, schemaPath)).bytes();
  const license = await Bun.file(resolve(root, licensePath)).bytes();
  if (
    sha256(yamlBytes) !== selection.upstream.sha256 ||
    sha256(license) !== selection.upstream.licenseSha256 ||
    sha256(await Bun.file(resolve(root, "browser/gpu/upstream/webgpu.h")).bytes()) !==
      selection.upstream.headerSha256
  )
    throw new Error("Pinned upstream schema/license hash mismatch");
  const input: unknown = await Bun.file(resolve(root, "browser/gpu/stream.json")).json();
  if (JSON.stringify(record(input).upstream) !== JSON.stringify(selection.upstream))
    throw new Error("Changed upstream pin");
  const tables = compileSchema(Bun.YAML.parse(new TextDecoder().decode(yamlBytes)), input);
  const hashes = Object.fromEntries(
    await Promise.all(
      fixedInputs.map(async (path) => [path, sha256(await Bun.file(resolve(root, path)).bytes())]),
    ),
  );
  const raw = `// Generated by tooling/gpu-stream.ts. Do not edit.\n// YAML and numeric enums: BSD-3-Clause; see ../upstream/LICENSE.\nimport type { Field, WireTables } from "../../../tooling/gpu-stream-model.ts";\n${tableSource(tables)}\nexport const gpuStreamSources = ${JSON.stringify(hashes, null, 2)};\nexport const gpuDescriptorAdapters = ${JSON.stringify(record(input).descriptors, null, 2)};\nexport const gpuEventRoutes = ${JSON.stringify(record(input).events, null, 2)};\nexport const gpuSentinels = ${JSON.stringify(record(input).sentinels, null, 2)};\nexport const gpuDictionaryMembers = ${JSON.stringify(record(input).dictionaryMembers, null, 2)};\nexport const gpuDictionaryRules = ${JSON.stringify(record(input).dictionaryRules, null, 2)};\nexport const gpuObjectKinds = ${JSON.stringify(record(input).objectKinds, null, 2)};\nexport const gpuCOutputs = ${JSON.stringify(record(input).cOutput, null, 2)};\nexport const gpuWholeMapSize = 0xffffffffffffffffn;\n`;
  const geometry = `// Generated by tooling/gpu-stream.ts. Geometry only; no GPU activation.\nexport const gpuPayloadLayout = ${JSON.stringify(record(input).payloadArena, null, 2)};\n${recordConstants(
    tables,
  )
    .map(([name, value]) => `export const ${name} = ${value};\n`)
    .join("")}`;
  const formatter = { bin: pinnedOxfmt(), config: await syncFormatterConfig(options) };
  const content = [
    await formatOutput(outputs[0], raw, formatter, options),
    cHeader(tables, hashes, record(record(input).objectKinds), record(record(input).payloadArena)),
    await formatOutput(outputs[2], geometry, formatter, options),
  ];
  for (const [index, path] of outputs.entries()) {
    const expected = content[index];
    if (expected === undefined) throw new Error("Missing generated output");
    if (!check) {
      await Bun.write(resolve(root, path), expected);
      continue;
    }
    if (
      !(await Bun.file(resolve(root, path)).exists()) ||
      (await Bun.file(resolve(root, path)).text()) !== expected
    )
      throw new Error(`Stale GPU output: ${path}`);
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--check")) throw new Error("Usage: gpu-stream.ts [--check]");
  await generate(packageRoot, args.includes("--check"));
}
