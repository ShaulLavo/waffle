import {
  arrayAppend,
  arrayIsArray,
  DataViewConstructor,
  dataViewGetBigUint64,
  dataViewGetFloat64,
  dataViewGetUint32,
  dataViewSetBigUint64,
  dataViewSetFloat64,
  dataViewSetUint32,
  decodeUtf8Strict,
  encodeUtf8Prefix,
  objectDefineProperty,
  objectFreeze,
  objectHasOwn,
  objectKeys,
  reflectGet,
  stringIsWellFormed,
  typedArrayByteLength,
  typedArrayByteOffset,
  typedArraySet,
  typedArrayBuffer,
  Uint8ArrayConstructor,
} from "../intrinsics.ts";
import { ProcessErrno, ProcessError, type JobLifetime, type ProcessKind } from "../types.js";
import {
  isPlainObject,
  MAX_INLINE_VALUE_DEPTH,
  type WirePipe,
  type WireResource,
} from "./attachment.ts";
import { OWNER_BODY_MAX_BYTES } from "./lane.ts";

/**
 * The flat binary form of a spawn request in an image's body region. One module owns both
 * directions. The producer is trusted worker JS, but the owner treats the bytes as untrusted:
 * it decodes only its private copy, refuses any count or length that runs past the frame,
 * ill-formed UTF-8, unknown rights bits and unsupported `worker` values, and builds every
 * object with own-property definition so a variable named `__proto__` survives.
 *
 * Little-endian. A string is a u32 byte length and its UTF-8 bytes; an array is a u32 count and
 * its items; optional fields are announced by bits in the leading flags word.
 */

interface OwnerWireBinding {
  readonly fd: number;
  readonly reference: number;
  readonly rightsBase: bigint;
  readonly rightsInheriting: bigint;
  readonly preopen?: string;
}

/** Everything the owner needs in its turns, and nothing that holds a reference. */
export interface OwnerRequestBody {
  readonly executable: string;
  readonly processKind?: ProcessKind;
  readonly argv: string[];
  readonly env: Record<string, string>;
  readonly cwd: string;
  readonly job: number;
  readonly jobLifetime?: JobLifetime;
  readonly fds: { child: number; parent: number }[];
  readonly worker?: Readonly<Record<string, unknown>>;
  readonly cgroup?: string;
  readonly bindings: OwnerWireBinding[];
  readonly resources: WireResource[];
  /** The executor's launch data travels in the attachment. */
  readonly launchData: boolean;
}

/** Wire frame version and request discriminator for an image's `OwnerRequestLane`. */
export const REQUEST_VERSION = 1;
export const OwnerRequestKind = objectFreeze({
  SPAWN: 1,
  KILL_PID: 2,
  KILL_JOB: 3,
} as const);

/** Decoded request frame from an image's `OwnerRequestLane`. */
export type DecodedOwnerRequest =
  | { readonly kind: typeof OwnerRequestKind.SPAWN; readonly body: OwnerRequestBody }
  | {
      readonly kind: typeof OwnerRequestKind.KILL_PID;
      readonly pid: number;
      readonly signal: number;
    }
  | {
      readonly kind: typeof OwnerRequestKind.KILL_JOB;
      readonly job: number;
      readonly signal: number;
    };

/** WASI rights Waffle defines: every bit through SOCK_ACCEPT, plus the two set-mode rights. */
export const KNOWN_RIGHTS = 0x3_3fff_ffffn;

const FLAG_PROCESS_KIND = 1;
const FLAG_JOB_LIFETIME = 2;
const FLAG_WORKER = 4;
const FLAG_CGROUP = 8;
const FLAG_LAUNCH_DATA = 16;
const FLAGS = FLAG_PROCESS_KIND | FLAG_JOB_LIFETIME | FLAG_WORKER | FLAG_CGROUP | FLAG_LAUNCH_DATA;
const FLAG_PREOPEN = 1;

const RESOURCE_VFS = 1;
const RESOURCE_PIPE = 2;
const RESOURCE_PTY = 3;
const RESOURCE_MACHINE_ID_FILE = 4;
const RESOURCE_PLAIN = 5;
const RESOURCE_PLAIN_ATTACHED = 6;

const VALUE_UNDEFINED = 0;
const VALUE_NULL = 1;
const VALUE_FALSE = 2;
const VALUE_TRUE = 3;
const VALUE_NUMBER = 4;
const VALUE_STRING = 5;
const VALUE_ARRAY = 6;
const VALUE_OBJECT = 7;

const tooBig = () => new ProcessError(ProcessErrno.TOOBIG, "spawn request is too large");
const malformed = () => new ProcessError(ProcessErrno.INVAL, "malformed spawn request");
const unsupported = () =>
  new ProcessError(ProcessErrno.INVAL, "spawn worker data must be plain data");

/** Operators only: `Number.isInteger` is a mutable builtin in the guest realm. */
function isInteger(value: unknown): value is number {
  return typeof value === "number" && value % 1 === 0;
}

class Writer {
  private bytes = new Uint8ArrayConstructor(1024);
  private view = new DataViewConstructor(typedArrayBuffer(this.bytes));
  private length = 0;
  private reserve(count: number): number {
    const at = this.length;
    const needed = at + count;
    if (needed > OWNER_BODY_MAX_BYTES) throw tooBig();
    let capacity = typedArrayByteLength(this.bytes);
    if (needed <= capacity) {
      this.length = needed;
      return at;
    }
    while (capacity < needed) capacity *= 2;
    const grown = new Uint8ArrayConstructor(capacity);
    typedArraySet(grown, new Uint8ArrayConstructor(typedArrayBuffer(this.bytes), 0, at));
    this.bytes = grown;
    this.view = new DataViewConstructor(typedArrayBuffer(grown));
    this.length = needed;
    return at;
  }
  u8(value: number): void {
    const at = this.reserve(1);
    this.bytes[at] = value;
  }
  /** A value that does not fit is malformed, never wrapped. */
  u32(value: number): void {
    if (!isInteger(value) || value < 0 || value > 0xffffffff) throw malformed();
    const at = this.reserve(4);
    dataViewSetUint32(this.view, at, value, true);
  }
  i32(value: number): void {
    if (!isInteger(value) || value < -0x80000000 || value > 0x7fffffff) throw malformed();
    const at = this.reserve(4);
    dataViewSetUint32(this.view, at, value >>> 0, true);
  }
  u64(value: bigint): void {
    const at = this.reserve(8);
    dataViewSetBigUint64(this.view, at, value, true);
  }
  f64(value: number): void {
    const at = this.reserve(8);
    dataViewSetFloat64(this.view, at, value, true);
  }
  string(value: string): void {
    if (typeof value !== "string" || !stringIsWellFormed(value)) throw malformed();
    // At most three bytes per UTF-16 unit; one byte past the limit proves it oversized.
    const room = OWNER_BODY_MAX_BYTES - this.length + 1;
    const encoded = encodeUtf8Prefix(value, value.length * 3 < room ? value.length * 3 : room);
    const count = typedArrayByteLength(encoded);
    this.u32(count);
    const at = this.reserve(count);
    typedArraySet(new Uint8ArrayConstructor(typedArrayBuffer(this.bytes), at, count), encoded);
  }
  finish(): Uint8Array {
    return new Uint8ArrayConstructor(typedArrayBuffer(this.bytes), 0, this.length);
  }
}

class Reader {
  private readonly view: DataView;
  private readonly byteOffset: number;
  private readonly byteLength: number;
  private at = 0;
  constructor(private readonly bytes: Uint8Array) {
    this.byteOffset = typedArrayByteOffset(bytes);
    this.byteLength = typedArrayByteLength(bytes);
    this.view = new DataViewConstructor(typedArrayBuffer(bytes), this.byteOffset, this.byteLength);
  }
  private take(count: number): number {
    const at = this.at;
    if (count < 0 || at + count > this.byteLength) throw malformed();
    this.at = at + count;
    return at;
  }
  u8(): number {
    return this.bytes[this.take(1)]!;
  }
  u32(): number {
    return dataViewGetUint32(this.view, this.take(4), true);
  }
  i32(): number {
    return dataViewGetUint32(this.view, this.take(4), true) | 0;
  }
  u64(): bigint {
    return dataViewGetBigUint64(this.view, this.take(8), true);
  }
  f64(): number {
    return dataViewGetFloat64(this.view, this.take(8), true);
  }
  /** A count of items each at least `minimum` bytes long: bounded by the bytes that remain. */
  count(minimum: number): number {
    const count = this.u32();
    if (count * minimum > this.byteLength - this.at) throw malformed();
    return count;
  }
  string(): string {
    const count = this.u32();
    const at = this.take(count);
    try {
      return decodeUtf8Strict(
        new Uint8ArrayConstructor(typedArrayBuffer(this.bytes), this.byteOffset + at, count),
      );
    } catch {
      throw malformed();
    }
  }
  end(): void {
    if (this.at !== this.byteLength) throw malformed();
  }
}

/** Define, never assign: an own `__proto__` key is a valid name. */
function defineOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  // A null-prototype descriptor: an inherited `get` or `set` can never join it.
  const descriptor = {
    __proto__: null,
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  };
  objectDefineProperty(target, key, descriptor as PropertyDescriptor);
}

function writeValue(writer: Writer, value: unknown, depth: number): void {
  if (depth > MAX_INLINE_VALUE_DEPTH) throw unsupported();
  if (value === undefined) return writer.u8(VALUE_UNDEFINED);
  if (value === null) return writer.u8(VALUE_NULL);
  if (value === false) return writer.u8(VALUE_FALSE);
  if (value === true) return writer.u8(VALUE_TRUE);
  if (typeof value === "number") {
    writer.u8(VALUE_NUMBER);
    return writer.f64(value);
  }
  if (typeof value === "string") {
    writer.u8(VALUE_STRING);
    return writer.string(value);
  }
  if (arrayIsArray(value)) return writeArray(writer, value, depth);
  if (!isPlainObject(value)) throw unsupported();
  const keys = objectKeys(value);
  writer.u8(VALUE_OBJECT);
  writer.u32(keys.length);
  for (let index = 0; index < keys.length; index++) {
    writer.string(keys[index]!);
    writeValue(writer, reflectGet(value, keys[index]!), depth + 1);
  }
}

function writeArray(writer: Writer, value: readonly unknown[], depth: number): void {
  writer.u8(VALUE_ARRAY);
  writer.u32(value.length);
  for (let index = 0; index < value.length; index++) writeValue(writer, value[index], depth + 1);
}

function readValue(reader: Reader, depth: number): unknown {
  if (depth > MAX_INLINE_VALUE_DEPTH) throw unsupported();
  const tag = reader.u8();
  if (tag === VALUE_UNDEFINED) return undefined;
  if (tag === VALUE_NULL) return null;
  if (tag === VALUE_FALSE) return false;
  if (tag === VALUE_TRUE) return true;
  if (tag === VALUE_NUMBER) return reader.f64();
  if (tag === VALUE_STRING) return reader.string();
  if (tag === VALUE_ARRAY) {
    const count = reader.count(1);
    const items: unknown[] = [];
    for (let index = 0; index < count; index++) arrayAppend(items, readValue(reader, depth + 1));
    return items;
  }
  if (tag !== VALUE_OBJECT) throw malformed();
  const count = reader.count(5);
  const object: Record<string, unknown> = {};
  for (let index = 0; index < count; index++) {
    const key = reader.string();
    defineOwn(object, key, readValue(reader, depth + 1));
  }
  return object;
}

function writePipe(writer: Writer, pipe: WirePipe): void {
  writer.string(pipe.pipeId);
  if (pipe.mode !== "read" && pipe.mode !== "write") throw malformed();
  writer.u8(pipe.mode === "read" ? 0 : 1);
  writer.u32(pipe.slot);
  writer.u32(pipe.incarnation);
}

function readPipe(reader: Reader): WirePipe {
  const pipeId = reader.string();
  const mode = reader.u8();
  if (mode > 1) throw malformed();
  return {
    pipeId,
    mode: mode === 0 ? "read" : "write",
    slot: reader.u32(),
    incarnation: reader.u32(),
  };
}

function writeResource(writer: Writer, resource: WireResource): void {
  if (resource.kind === "vfs") {
    if (resource.resource !== "file" && resource.resource !== "directory") throw malformed();
    writer.u8(RESOURCE_VFS);
    writer.u8(resource.resource === "file" ? 0 : 1);
    // Any non-negative integer: the owner, not the codec, refuses one SPAWN_FDS cannot carry.
    return writeIndex(writer, resource.kernelFd);
  }
  if (resource.kind === "machine-id-file") {
    writer.u8(RESOURCE_MACHINE_ID_FILE);
    writer.string(resource.machineId);
    return writer.u32(resource.fdflags);
  }
  if (resource.kind === "plain") {
    writer.u8(RESOURCE_PLAIN);
    return writeValue(writer, resource.token, 0);
  }
  if (resource.kind === "plain-attached") return writer.u8(RESOURCE_PLAIN_ATTACHED);
  if (resource.kind === "pipe") {
    writer.u8(RESOURCE_PIPE);
    return writePipe(writer, resource);
  }
  if (resource.kind !== "pty" || (resource.role !== "master" && resource.role !== "slave"))
    throw malformed();
  writer.u8(RESOURCE_PTY);
  writer.u8(resource.role === "master" ? 0 : 1);
  writePipe(writer, resource.read);
  writePipe(writer, resource.write);
}

function readResource(reader: Reader): WireResource {
  const kind = reader.u8();
  if (kind === RESOURCE_VFS) {
    const resource = readEnum(reader, "file", "directory");
    return { kind: "vfs", resource, kernelFd: readIndex(reader) };
  }
  if (kind === RESOURCE_MACHINE_ID_FILE)
    return { kind: "machine-id-file", machineId: reader.string(), fdflags: reader.u32() };
  if (kind === RESOURCE_PLAIN) return { kind: "plain", token: readValue(reader, 0) };
  if (kind === RESOURCE_PLAIN_ATTACHED) return { kind: "plain-attached" };
  if (kind === RESOURCE_PIPE) return { kind: "pipe", ...readPipe(reader) };
  if (kind !== RESOURCE_PTY) throw malformed();
  const role = reader.u8();
  if (role > 1) throw malformed();
  return {
    kind: "pty",
    role: role === 0 ? "master" : "slave",
    read: readPipe(reader),
    write: readPipe(reader),
  };
}

function writeRights(writer: Writer, rights: bigint): void {
  if (typeof rights !== "bigint" || rights < 0n || (rights & ~KNOWN_RIGHTS) !== 0n)
    throw malformed();
  writer.u64(rights);
}

function readRights(reader: Reader): bigint {
  const rights = reader.u64();
  if ((rights & ~KNOWN_RIGHTS) !== 0n) throw malformed();
  return rights;
}

/** Throws E2BIG past the 128 KiB limit, before anything reaches the body region. */
const MAX_INDEX = 2 ** 53 - 1;

function writeIndex(writer: Writer, value: number): void {
  if (!isInteger(value) || value < 0 || value > MAX_INDEX) throw malformed();
  writer.f64(value);
}

function readIndex(reader: Reader): number {
  const value = reader.f64();
  if (!isInteger(value) || value < 0 || value > MAX_INDEX) throw malformed();
  return value;
}

/** An optional field as the request owns it: an inherited property is never read. */
function own(object: object, key: string): unknown {
  return objectHasOwn(object, key) ? reflectGet(object, key) : undefined;
}

export function encodeOwnerRequest(request: OwnerRequestBody): Uint8Array {
  const writer = new Writer();
  writer.u8(REQUEST_VERSION);
  writer.u8(OwnerRequestKind.SPAWN);
  const processKind = own(request, "processKind") as ProcessKind | undefined;
  const jobLifetime = own(request, "jobLifetime") as JobLifetime | undefined;
  const worker = own(request, "worker");
  const cgroup = own(request, "cgroup") as string | undefined;
  const flags =
    (processKind === undefined ? 0 : FLAG_PROCESS_KIND) |
    (jobLifetime === undefined ? 0 : FLAG_JOB_LIFETIME) |
    (worker === undefined ? 0 : FLAG_WORKER) |
    (cgroup === undefined ? 0 : FLAG_CGROUP) |
    (own(request, "launchData") === true ? FLAG_LAUNCH_DATA : 0);
  writer.u32(flags);
  writer.string(request.executable);
  if (processKind !== undefined) writer.u8(processKind === "thread" ? 1 : 0);
  writer.u32(request.argv.length);
  for (let index = 0; index < request.argv.length; index++) writer.string(request.argv[index]!);
  const names = objectKeys(request.env);
  writer.u32(names.length);
  for (let index = 0; index < names.length; index++) {
    writer.string(names[index]!);
    writer.string(reflectGet(request.env, names[index]!) as string);
  }
  writer.string(request.cwd);
  writer.i32(request.job);
  if (jobLifetime !== undefined) writer.u8(jobLifetime === "caller-fatal" ? 1 : 0);
  writer.u32(request.fds.length);
  for (let index = 0; index < request.fds.length; index++) {
    writer.i32(request.fds[index]!.child);
    writer.i32(request.fds[index]!.parent);
  }
  if (worker !== undefined) writeValue(writer, worker, 0);
  if (cgroup !== undefined) writer.string(cgroup);
  writer.u32(request.bindings.length);
  for (let index = 0; index < request.bindings.length; index++) {
    const binding = request.bindings[index]!;
    const preopen = own(binding, "preopen") as string | undefined;
    writer.u32(preopen === undefined ? 0 : FLAG_PREOPEN);
    writer.u32(binding.fd);
    writer.u32(binding.reference);
    writeRights(writer, binding.rightsBase);
    writeRights(writer, binding.rightsInheriting);
    if (preopen !== undefined) writer.string(preopen);
  }
  writer.u32(request.resources.length);
  for (let index = 0; index < request.resources.length; index++)
    writeResource(writer, request.resources[index]!);
  return writer.finish();
}

export function encodeOwnerKillPid(pid: number, signal: number): Uint8Array {
  const writer = new Writer();
  writer.u8(REQUEST_VERSION);
  writer.u8(OwnerRequestKind.KILL_PID);
  writer.i32(pid);
  writer.i32(signal);
  return writer.finish();
}

export function encodeOwnerKillJob(job: number, signal: number): Uint8Array {
  const writer = new Writer();
  writer.u8(REQUEST_VERSION);
  writer.u8(OwnerRequestKind.KILL_JOB);
  writer.i32(job);
  writer.i32(signal);
  return writer.finish();
}

/** Decode any versioned request frame from the owner's private copy. */
export function decodeOwnerRequestFrame(bytes: Uint8Array): DecodedOwnerRequest {
  if (typedArrayByteLength(bytes) > OWNER_BODY_MAX_BYTES) throw tooBig();
  const reader = new Reader(bytes);
  if (reader.u8() !== REQUEST_VERSION) throw malformed();
  const kind = reader.u8();
  switch (kind) {
    case OwnerRequestKind.SPAWN:
      return { kind: OwnerRequestKind.SPAWN, body: readSpawnBody(reader) };
    case OwnerRequestKind.KILL_PID: {
      const pid = reader.i32();
      const signal = reader.i32();
      reader.end();
      return { kind: OwnerRequestKind.KILL_PID, pid, signal };
    }
    case OwnerRequestKind.KILL_JOB: {
      const job = reader.i32();
      const signal = reader.i32();
      reader.end();
      return { kind: OwnerRequestKind.KILL_JOB, job, signal };
    }
    default:
      throw malformed();
  }
}

/** Decode a spawn request frame from the owner's private copy. Any inconsistency is EINVAL. */
export function decodeOwnerRequest(bytes: Uint8Array): OwnerRequestBody {
  const frame = decodeOwnerRequestFrame(bytes);
  if (frame.kind !== OwnerRequestKind.SPAWN) throw malformed();
  return frame.body;
}

function readSpawnBody(reader: Reader): OwnerRequestBody {
  const flags = reader.u32();
  if (flags & ~FLAGS) throw malformed();
  const executable = reader.string();
  const processKind = flags & FLAG_PROCESS_KIND ? readEnum(reader, "process", "thread") : undefined;
  const argv: string[] = [];
  const argc = reader.count(4);
  for (let index = 0; index < argc; index++) arrayAppend(argv, reader.string());
  const env: Record<string, string> = {};
  const envc = reader.count(8);
  for (let index = 0; index < envc; index++) {
    const name = reader.string();
    defineOwn(env, name, reader.string());
  }
  const cwd = reader.string();
  const job = reader.i32();
  const jobLifetime =
    flags & FLAG_JOB_LIFETIME ? readEnum(reader, "independent", "caller-fatal") : undefined;
  const fds: { child: number; parent: number }[] = [];
  const fdc = reader.count(8);
  for (let index = 0; index < fdc; index++)
    arrayAppend(fds, { child: reader.i32(), parent: reader.i32() });
  const worker = flags & FLAG_WORKER ? readValue(reader, 0) : undefined;
  if (flags & FLAG_WORKER && !isPlainObject(worker)) throw unsupported();
  const cgroup = flags & FLAG_CGROUP ? reader.string() : undefined;
  const bindings: OwnerWireBinding[] = [];
  const bindingCount = reader.count(28);
  for (let index = 0; index < bindingCount; index++) arrayAppend(bindings, readBinding(reader));
  const resources: WireResource[] = [];
  // A `plain-attached` resource encodes to one tag byte; inline `plain` scalars encode to two.
  const resourceCount = reader.count(1);
  for (let index = 0; index < resourceCount; index++) arrayAppend(resources, readResource(reader));
  reader.end();
  return {
    executable,
    ...(processKind === undefined ? {} : { processKind }),
    argv,
    env,
    cwd,
    job,
    ...(jobLifetime === undefined ? {} : { jobLifetime }),
    fds,
    ...(worker === undefined ? {} : { worker: worker as Record<string, unknown> }),
    ...(cgroup === undefined ? {} : { cgroup }),
    bindings,
    resources,
    launchData: (flags & FLAG_LAUNCH_DATA) !== 0,
  };
}

function readEnum<A extends string, B extends string>(reader: Reader, zero: A, one: B): A | B {
  const value = reader.u8();
  if (value > 1) throw malformed();
  return value === 0 ? zero : one;
}

function readBinding(reader: Reader): OwnerWireBinding {
  const flags = reader.u32();
  if (flags & ~FLAG_PREOPEN) throw malformed();
  const fd = reader.u32();
  const reference = reader.u32();
  const rightsBase = readRights(reader);
  const rightsInheriting = readRights(reader);
  const binding = { fd, reference, rightsBase, rightsInheriting };
  return flags & FLAG_PREOPEN ? { ...binding, preopen: reader.string() } : binding;
}
