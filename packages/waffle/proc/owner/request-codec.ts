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
import type { StageFileAction, StagePreopenSpec } from "../../vfs/kernel/process-table.js";
import type { OpenOptions } from "../../vfs/types.js";
import { ProcessErrno, ProcessError, type JobLifetime, type ProcessKind } from "../types.js";
import {
  isPlainObject,
  MAX_INLINE_VALUE_DEPTH,
  type WirePipe,
  type WireResource,
} from "./attachment.ts";
import { TtyOwnerRequestKind } from "../tty/endpoint.ts";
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

export interface OwnerWireBinding {
  readonly fd: number;
  readonly reference: number;
  readonly rightsBase: bigint;
  readonly rightsInheriting: bigint;
  readonly preopen?: string;
  readonly cloexec?: boolean;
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
  /** Exact-table descriptor policy (POSIX spawn). */
  readonly exactDescriptors?: boolean;
  readonly observeStart?: boolean;
  /** Optional `POSIX_SPAWN_SETSIGMASK` 64-bit signal mask. */
  readonly signalMask?: bigint;
  /** Optional `POSIX_SPAWN_SETSIGDEF` 64-bit signal default reset mask. */
  readonly signalDefault?: bigint;
  /** Optional ordered `posix_spawn` file actions staged via `STAGE_CONTEXT` (I6). */
  readonly stageActions?: readonly StageFileAction[];
  /** Optional implicit preopens placed after `FD_CLOEXEC` drop during `STAGE_CONTEXT` (I6). */
  readonly stagePreopens?: readonly StagePreopenSpec[];
  /** Optional colon-delimited PATH string for bare-name lookup at child's final staged cwd. */
  readonly searchPath?: string;
  /** POSIX_SPAWN_SETPGROUP: 0 makes the child a group leader; a positive id joins that group. */
  readonly pgroup?: number;
  /** POSIX_SPAWN_SETSID: the child leads a new session and process group. */
  readonly setsid?: boolean;
  /** Host-only: attach this host-held PTY master as the child session's controlling terminal. */
  readonly hostTerminalMaster?: number;
  /** Host-only: per-command program policy inherited by the child and its descendants. */
  readonly hostPrograms?: "byte-backed" | "guest";
}

/** Wire frame version and request discriminator for an image's `OwnerRequestLane`. */
export const REQUEST_VERSION = 1;
export const OwnerRequestKind = objectFreeze({
  SPAWN: 1,
  KILL_PID: 2,
  KILL_JOB: 3,
  SETPGID: 4,
  SETSID: 5,
  KILL_GROUP: 6,
  TTY_OPENPT: TtyOwnerRequestKind.TTY_OPENPT,
  TTY_OPEN_PEER: TtyOwnerRequestKind.TTY_OPEN_PEER,
  TTY_READ: TtyOwnerRequestKind.TTY_READ,
  TTY_WRITE: TtyOwnerRequestKind.TTY_WRITE,
  TTY_IOCTL: TtyOwnerRequestKind.TTY_IOCTL,
  TTY_CLOSE: TtyOwnerRequestKind.TTY_CLOSE,
  TTY_OPEN_SLAVE: TtyOwnerRequestKind.TTY_OPEN_SLAVE,
  TTY_OPEN_CTTY: TtyOwnerRequestKind.TTY_OPEN_CTTY,
  // 15 reserved for future TTY request kind.
  FORK_RESERVE: 16,
  FORK_CANCEL: 17,
  FORK_EXEC: 18,
  FORK_EXIT: 19,
  SIGNAL_DISPOSITION: 20,
  SIGNAL_MASK: 21,
  DEFAULT_STOP: 22,
  START_STATUS: 23,
  RELEASE_START_STATUS: 24,
} as const);

/** 24-byte child-mode signal snapshot carried by `FORK_EXEC`. */
export interface OwnerForkSignalMasks {
  readonly signalMask: bigint;
  readonly signalIgnore: bigint;
  readonly signalPending: bigint;
}

/** Wire outcome kind for fixed-frame `FORK_EXIT`. */
const ForkExitOutcomeKind = objectFreeze({ EXITED: 0, SIGNALED: 1 } as const);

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
    }
  | {
      readonly kind: typeof OwnerRequestKind.SETPGID;
      readonly pid: number;
      readonly pgid: number;
    }
  | { readonly kind: typeof OwnerRequestKind.SETSID }
  | {
      readonly kind: typeof OwnerRequestKind.KILL_GROUP;
      readonly pgid: number;
      readonly signal: number;
    }
  | {
      readonly kind: typeof OwnerRequestKind.TTY_OPENPT;
      readonly flags: number;
    }
  | {
      readonly kind: typeof OwnerRequestKind.TTY_OPEN_PEER;
      readonly masterEndpointId: number;
      readonly flags: number;
    }
  | {
      readonly kind: typeof OwnerRequestKind.TTY_READ;
      readonly endpointId: number;
      readonly maxBytes: number;
      readonly nonBlock: boolean;
      readonly sigttinSuppressed: boolean;
      readonly sigttinHandled: boolean;
    }
  | {
      readonly kind: typeof OwnerRequestKind.TTY_WRITE;
      readonly endpointId: number;
      readonly nonBlock: boolean;
      readonly sigttouSuppressed: boolean;
      readonly sigttouHandled: boolean;
      readonly bytes: Uint8Array;
    }
  | {
      readonly kind: typeof OwnerRequestKind.TTY_IOCTL;
      readonly endpointId: number;
      readonly request: number;
      readonly argInt: number;
      readonly sigttouSuppressed: boolean;
      readonly sigttouHandled: boolean;
      readonly payload: Uint8Array;
    }
  | {
      readonly kind: typeof OwnerRequestKind.TTY_CLOSE;
      readonly endpointId: number;
    }
  | {
      readonly kind: typeof OwnerRequestKind.TTY_OPEN_SLAVE;
      readonly slot: number;
      readonly generation: number;
      readonly flags: number;
    }
  | {
      readonly kind: typeof OwnerRequestKind.TTY_OPEN_CTTY;
      readonly flags: number;
    }
  | { readonly kind: typeof OwnerRequestKind.FORK_RESERVE }
  | {
      readonly kind: typeof OwnerRequestKind.FORK_CANCEL;
      readonly reservationPid: number;
    }
  | {
      readonly kind: typeof OwnerRequestKind.FORK_EXIT;
      readonly reservationPid: number;
      readonly outcomeKind: "exited" | "signaled";
      readonly outcomeCode: number;
    }
  | {
      readonly kind: typeof OwnerRequestKind.FORK_EXEC;
      readonly reservationPid: number;
      readonly signals: OwnerForkSignalMasks;
      readonly body: OwnerRequestBody;
    }
  | {
      readonly kind: typeof OwnerRequestKind.SIGNAL_DISPOSITION;
      readonly signal: number;
      readonly mode: number;
    }
  | {
      readonly kind: typeof OwnerRequestKind.SIGNAL_MASK;
      readonly how: number;
      readonly set?: bigint;
    }
  | { readonly kind: typeof OwnerRequestKind.DEFAULT_STOP; readonly signal: number }
  | { readonly kind: typeof OwnerRequestKind.START_STATUS; readonly pid: number }
  | { readonly kind: typeof OwnerRequestKind.RELEASE_START_STATUS; readonly pid: number };

/** WASI rights Waffle defines: every bit through SOCK_ACCEPT, plus the two set-mode rights. */
export const KNOWN_RIGHTS = 0x3_3fff_ffffn;

const FLAG_PROCESS_KIND = 1;
const FLAG_JOB_LIFETIME = 2;
const FLAG_WORKER = 4;
const FLAG_CGROUP = 8;
const FLAG_LAUNCH_DATA = 16;
const FLAG_STAGE_ACTIONS = 32;
const FLAG_STAGE_PREOPENS = 64;
const FLAG_PGROUP = 128;
const FLAG_SETSID = 256;
const FLAG_EXACT_DESCRIPTORS = 512;
const FLAG_SIGNAL_MASK = 1024;
const FLAG_SIGNAL_DEFAULT = 2048;
const FLAG_SEARCH_PATH = 4096;
const FLAG_HOST_TERMINAL_MASTER = 8192;
const FLAG_HOST_PROGRAMS = 16384;
const FLAG_OBSERVE_START = 32768;
const FLAGS =
  FLAG_PROCESS_KIND |
  FLAG_JOB_LIFETIME |
  FLAG_WORKER |
  FLAG_CGROUP |
  FLAG_LAUNCH_DATA |
  FLAG_STAGE_ACTIONS |
  FLAG_STAGE_PREOPENS |
  FLAG_PGROUP |
  FLAG_SETSID |
  FLAG_EXACT_DESCRIPTORS |
  FLAG_SIGNAL_MASK |
  FLAG_SIGNAL_DEFAULT |
  FLAG_SEARCH_PATH |
  FLAG_HOST_TERMINAL_MASTER |
  FLAG_HOST_PROGRAMS |
  FLAG_OBSERVE_START;
const FLAG_PREOPEN = 1;
const FLAG_CLOEXEC = 2;
const BINDING_FLAGS = FLAG_PREOPEN | FLAG_CLOEXEC;

const ACTION_OPEN = 1;
const ACTION_CLOSE = 2;
const ACTION_DUP2 = 3;
const ACTION_CHDIR = 4;
const ACTION_FCHDIR = 5;
const ACTION_CLOSEFROM = 6;

const OPEN_CREATE = 1;
const OPEN_EXCLUSIVE = 2;
const OPEN_TRUNCATE = 4;
const OPEN_APPEND = 8;
const OPEN_SYNC = 16;
const OPEN_NOFOLLOW = 32;
const OPEN_DIRECTORY = 64;
const OPEN_HAS_MODE = 128;
const OPEN_CLOEXEC = 256;
const OPEN_NONBLOCK = 512;
const OPEN_HAS_RIGHTS = 1024;
const OPEN_FLAGS_ALL =
  OPEN_CREATE |
  OPEN_EXCLUSIVE |
  OPEN_TRUNCATE |
  OPEN_APPEND |
  OPEN_SYNC |
  OPEN_NOFOLLOW |
  OPEN_DIRECTORY |
  OPEN_HAS_MODE |
  OPEN_CLOEXEC |
  OPEN_NONBLOCK |
  OPEN_HAS_RIGHTS;

const PREOPEN_HAS_MIN_FD = 1;
const PREOPEN_HAS_RIGHTS = 2;
const PREOPEN_FLAGS_ALL = PREOPEN_HAS_MIN_FD | PREOPEN_HAS_RIGHTS;
const MAX_STAGE_FD = 0x7fffffff;
const MAX_U64 = 0xffff_ffff_ffff_ffffn;

const RESOURCE_VFS = 1;
const RESOURCE_PIPE = 2;
const RESOURCE_TTY = 3;
const RESOURCE_MACHINE_ID_FILE = 4;
const RESOURCE_PLAIN = 5;
const RESOURCE_PLAIN_ATTACHED = 6;
const RESOURCE_SOCKET = 7;
const RESOURCE_UNTRANSFERABLE = 8;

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
  rawBytes(value: Uint8Array): void {
    const count = typedArrayByteLength(value);
    this.u32(count);
    const at = this.reserve(count);
    typedArraySet(new Uint8ArrayConstructor(typedArrayBuffer(this.bytes), at, count), value);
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
  constructor(
    private readonly bytes: Uint8Array,
    length = typedArrayByteLength(bytes),
  ) {
    this.byteOffset = typedArrayByteOffset(bytes);
    if (!isInteger(length) || length < 0 || length > typedArrayByteLength(bytes)) throw malformed();
    this.byteLength = length;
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
  rawBytes(): Uint8Array {
    const count = this.u32();
    const at = this.take(count);
    const out = new Uint8ArrayConstructor(count);
    typedArraySet(
      out,
      new Uint8ArrayConstructor(typedArrayBuffer(this.bytes), this.byteOffset + at, count),
    );
    return out;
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

function writeOptionalIncarnation(writer: Writer, value: number | undefined): void {
  if (value === undefined) {
    writer.u32(0);
    return;
  }
  if (!isInteger(value) || value < 0 || value > 0xffff_ffff) throw malformed();
  writer.u32(value);
}

function writeResource(writer: Writer, resource: WireResource): void {
  if (resource.kind === "vfs") {
    if (resource.resource !== "file" && resource.resource !== "directory") throw malformed();
    writer.u8(RESOURCE_VFS);
    writer.u8(resource.resource === "file" ? 0 : 1);
    // Any non-negative integer: the owner, not the codec, refuses one SPAWN_FDS cannot carry.
    writeIndex(writer, resource.kernelFd);
    return writeOptionalIncarnation(writer, resource.slotIncarnation);
  }
  if (resource.kind === "socket") {
    writer.u8(RESOURCE_SOCKET);
    writeIndex(writer, resource.kernelFd);
    return writeOptionalIncarnation(writer, resource.slotIncarnation);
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
  if (resource.kind === "untransferable") {
    if (resource.reason !== "dropped" && resource.reason !== "socket") throw malformed();
    writer.u8(RESOURCE_UNTRANSFERABLE);
    return writer.u8(resource.reason === "socket" ? 1 : 0);
  }
  if (resource.kind === "pipe") {
    writer.u8(RESOURCE_PIPE);
    return writePipe(writer, resource);
  }
  if (resource.kind !== "tty" || (resource.role !== "master" && resource.role !== "slave"))
    throw malformed();
  writer.u8(RESOURCE_TTY);
  let roleByte = 1;
  if (resource.role === "master") roleByte = 0;
  else if (resource.viaCtty) roleByte = 3;
  else if (resource.hostTerminalSlave) roleByte = 5;
  writer.u8(roleByte);
  writer.u32(resource.slot);
  writer.u32(resource.generation);
  writer.u32(resource.endpointId);
}

function readResource(reader: Reader): WireResource {
  const kind = reader.u8();
  if (kind === RESOURCE_VFS) {
    const resource = readEnum(reader, "file", "directory");
    const kernelFd = readIndex(reader);
    const slotIncarnation = reader.u32();
    return {
      kind: "vfs",
      resource,
      kernelFd,
      ...(slotIncarnation !== 0 ? { slotIncarnation } : {}),
    };
  }
  if (kind === RESOURCE_SOCKET) {
    const kernelFd = readIndex(reader);
    const slotIncarnation = reader.u32();
    return {
      kind: "socket",
      kernelFd,
      ...(slotIncarnation !== 0 ? { slotIncarnation } : {}),
    };
  }
  if (kind === RESOURCE_MACHINE_ID_FILE)
    return { kind: "machine-id-file", machineId: reader.string(), fdflags: reader.u32() };
  if (kind === RESOURCE_PLAIN) return { kind: "plain", token: readValue(reader, 0) };
  if (kind === RESOURCE_PLAIN_ATTACHED) return { kind: "plain-attached" };
  if (kind === RESOURCE_UNTRANSFERABLE)
    return { kind: "untransferable", reason: readEnum(reader, "dropped", "socket") };
  if (kind === RESOURCE_PIPE) return { kind: "pipe", ...readPipe(reader) };
  if (kind !== RESOURCE_TTY) throw malformed();
  const role = reader.u8();
  if (role !== 0 && role !== 1 && role !== 3 && role !== 5) throw malformed();
  return {
    kind: "tty",
    role: role === 0 ? "master" : "slave",
    ...(role === 3 ? { viaCtty: true } : {}),
    ...(role === 5 ? { hostTerminalSlave: true } : {}),
    slot: reader.u32(),
    generation: reader.u32(),
    endpointId: reader.u32(),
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

function writeStageFd(writer: Writer, value: unknown): void {
  if (!isInteger(value) || value < 0 || value > MAX_STAGE_FD) throw malformed();
  writer.i32(value);
}

function readStageFd(reader: Reader): number {
  const fd = reader.i32();
  if (fd < 0) throw malformed();
  return fd;
}

function writeStageRights(writer: Writer, value: unknown): void {
  if (typeof value !== "bigint" || value < 0n || value > MAX_U64) throw malformed();
  writer.u64(value);
}

function writeAccess(writer: Writer, value: unknown): void {
  if (value === "read") return writer.u8(0);
  if (value === "write") return writer.u8(1);
  if (value === "readwrite") return writer.u8(2);
  if (value === "search") return writer.u8(3);
  throw malformed();
}

function readAccess(reader: Reader): OpenOptions["access"] {
  const tag = reader.u8();
  if (tag === 0) return "read";
  if (tag === 1) return "write";
  if (tag === 2) return "readwrite";
  if (tag === 3) return "search";
  throw malformed();
}

function optionalBool(object: object, key: string): boolean {
  const value = own(object, key);
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw malformed();
  return value;
}

function writeOpenAction(writer: Writer, action: object): void {
  const options = own(action, "options");
  if (!options || typeof options !== "object") throw malformed();
  const cloexec = own(action, "cloexec");
  const nonBlock = own(action, "nonBlock");
  if (typeof cloexec !== "boolean" || typeof nonBlock !== "boolean") throw malformed();
  const mode = own(options, "mode");
  if (mode !== undefined && (!isInteger(mode) || mode < 0 || mode > 0xffff)) throw malformed();
  const rights = own(action, "rights");
  let openFlags = 0;
  if (optionalBool(options, "create")) openFlags |= OPEN_CREATE;
  if (optionalBool(options, "exclusive")) openFlags |= OPEN_EXCLUSIVE;
  if (optionalBool(options, "truncate")) openFlags |= OPEN_TRUNCATE;
  if (optionalBool(options, "append")) openFlags |= OPEN_APPEND;
  if (optionalBool(options, "sync")) openFlags |= OPEN_SYNC;
  if (optionalBool(options, "noFollow")) openFlags |= OPEN_NOFOLLOW;
  if (optionalBool(options, "directory")) openFlags |= OPEN_DIRECTORY;
  if (mode !== undefined) openFlags |= OPEN_HAS_MODE;
  if (cloexec) openFlags |= OPEN_CLOEXEC;
  if (nonBlock) openFlags |= OPEN_NONBLOCK;
  if (rights !== undefined) openFlags |= OPEN_HAS_RIGHTS;
  writer.u8(ACTION_OPEN);
  writeStageFd(writer, own(action, "targetFd"));
  writeAccess(writer, own(options, "access"));
  writer.u32(openFlags);
  if (mode !== undefined) writer.u32(mode);
  if (rights !== undefined) writeStageRights(writer, rights);
  writer.string(own(action, "path") as string);
}

function readOpenAction(reader: Reader): StageFileAction {
  const targetFd = readStageFd(reader);
  const access = readAccess(reader);
  const openFlags = reader.u32();
  if (openFlags & ~OPEN_FLAGS_ALL) throw malformed();
  const mode = openFlags & OPEN_HAS_MODE ? reader.u32() : undefined;
  if (mode !== undefined && mode > 0xffff) throw malformed();
  const rights = openFlags & OPEN_HAS_RIGHTS ? reader.u64() : undefined;
  const path = reader.string();
  const options: OpenOptions = {
    access,
    ...(openFlags & OPEN_CREATE ? { create: true } : {}),
    ...(openFlags & OPEN_EXCLUSIVE ? { exclusive: true } : {}),
    ...(openFlags & OPEN_TRUNCATE ? { truncate: true } : {}),
    ...(openFlags & OPEN_APPEND ? { append: true } : {}),
    ...(openFlags & OPEN_SYNC ? { sync: true } : {}),
    ...(openFlags & OPEN_NOFOLLOW ? { noFollow: true } : {}),
    ...(openFlags & OPEN_DIRECTORY ? { directory: true } : {}),
    ...(mode === undefined ? {} : { mode }),
  };
  return {
    kind: "open",
    targetFd,
    path,
    options,
    cloexec: (openFlags & OPEN_CLOEXEC) !== 0,
    nonBlock: (openFlags & OPEN_NONBLOCK) !== 0,
    ...(rights === undefined ? {} : { rights }),
  };
}

function writeStageAction(writer: Writer, raw: unknown): void {
  if (!raw || typeof raw !== "object") throw malformed();
  const kind = own(raw, "kind");
  if (kind === "open") return writeOpenAction(writer, raw);
  if (kind === "close") {
    writer.u8(ACTION_CLOSE);
    return writeStageFd(writer, own(raw, "fd"));
  }
  if (kind === "dup2") {
    writer.u8(ACTION_DUP2);
    writeStageFd(writer, own(raw, "oldFd"));
    return writeStageFd(writer, own(raw, "newFd"));
  }
  if (kind === "chdir") {
    writer.u8(ACTION_CHDIR);
    return writer.string(own(raw, "path") as string);
  }
  if (kind === "fchdir") {
    writer.u8(ACTION_FCHDIR);
    return writeStageFd(writer, own(raw, "fd"));
  }
  if (kind === "closefrom") {
    writer.u8(ACTION_CLOSEFROM);
    return writeStageFd(writer, own(raw, "lowFd"));
  }
  throw malformed();
}

function readStageAction(reader: Reader): StageFileAction {
  const tag = reader.u8();
  if (tag === ACTION_OPEN) return readOpenAction(reader);
  if (tag === ACTION_CLOSE) return { kind: "close", fd: readStageFd(reader) };
  if (tag === ACTION_DUP2)
    return { kind: "dup2", oldFd: readStageFd(reader), newFd: readStageFd(reader) };
  if (tag === ACTION_CHDIR) return { kind: "chdir", path: reader.string() };
  if (tag === ACTION_FCHDIR) return { kind: "fchdir", fd: readStageFd(reader) };
  if (tag === ACTION_CLOSEFROM) return { kind: "closefrom", lowFd: readStageFd(reader) };
  throw malformed();
}

function writeStagePreopen(writer: Writer, raw: unknown): void {
  if (!raw || typeof raw !== "object") throw malformed();
  const minFd = own(raw, "minFd");
  const rights = own(raw, "rights");
  let preopenFlags = 0;
  if (minFd !== undefined) preopenFlags |= PREOPEN_HAS_MIN_FD;
  if (rights !== undefined) preopenFlags |= PREOPEN_HAS_RIGHTS;
  writer.u8(preopenFlags);
  if (minFd !== undefined) writeStageFd(writer, minFd);
  if (rights !== undefined) writeStageRights(writer, rights);
  writer.string(own(raw, "path") as string);
}

function readStagePreopen(reader: Reader): StagePreopenSpec {
  const preopenFlags = reader.u8();
  if (preopenFlags & ~PREOPEN_FLAGS_ALL) throw malformed();
  const minFd = preopenFlags & PREOPEN_HAS_MIN_FD ? readStageFd(reader) : undefined;
  const rights = preopenFlags & PREOPEN_HAS_RIGHTS ? reader.u64() : undefined;
  const path = reader.string();
  return {
    path,
    ...(minFd === undefined ? {} : { minFd }),
    ...(rights === undefined ? {} : { rights }),
  };
}

interface SpawnOptionalFields {
  readonly processKind: ProcessKind | undefined;
  readonly jobLifetime: JobLifetime | undefined;
  readonly worker: unknown;
  readonly cgroup: string | undefined;
  readonly stageActions: readonly StageFileAction[] | undefined;
  readonly stagePreopens: readonly StagePreopenSpec[] | undefined;
  readonly pgroup: number | undefined;
  readonly exactDescriptors: boolean | undefined;
  readonly observeStart: boolean | undefined;
  readonly signalMask: unknown;
  readonly signalDefault: unknown;
  readonly searchPath: string | undefined;
  readonly hostTerminalMaster: number | undefined;
  readonly hostPrograms: "byte-backed" | "guest" | undefined;
  readonly flags: number;
}

function readHostOptionalFields(request: OwnerRequestBody): {
  readonly hostTerminalMaster: number | undefined;
  readonly hostPrograms: "byte-backed" | "guest" | undefined;
} {
  const hostTerminalMaster = own(request, "hostTerminalMaster");
  const hostPrograms = own(request, "hostPrograms");
  if (
    hostTerminalMaster !== undefined &&
    (!isInteger(hostTerminalMaster) || hostTerminalMaster <= 0 || hostTerminalMaster > 0xffffffff)
  )
    throw malformed();
  if (hostPrograms !== undefined && hostPrograms !== "byte-backed" && hostPrograms !== "guest")
    throw malformed();
  return {
    hostTerminalMaster: hostTerminalMaster as number | undefined,
    hostPrograms: hostPrograms as "byte-backed" | "guest" | undefined,
  };
}

function optionalSpawnFlags(
  fields: Omit<SpawnOptionalFields, "flags">,
  setsid: unknown,
  launchData: unknown,
): number {
  let flags = launchData === true ? FLAG_LAUNCH_DATA : 0;
  if (fields.processKind !== undefined) flags |= FLAG_PROCESS_KIND;
  if (fields.jobLifetime !== undefined) flags |= FLAG_JOB_LIFETIME;
  if (fields.worker !== undefined) flags |= FLAG_WORKER;
  if (fields.cgroup !== undefined) flags |= FLAG_CGROUP;
  if (fields.stageActions !== undefined) flags |= FLAG_STAGE_ACTIONS;
  if (fields.stagePreopens !== undefined) flags |= FLAG_STAGE_PREOPENS;
  if (fields.pgroup !== undefined) flags |= FLAG_PGROUP;
  if (setsid === true) flags |= FLAG_SETSID;
  if (fields.exactDescriptors === true) flags |= FLAG_EXACT_DESCRIPTORS;
  if (fields.observeStart === true) flags |= FLAG_OBSERVE_START;
  if (fields.signalMask !== undefined) flags |= FLAG_SIGNAL_MASK;
  if (fields.signalDefault !== undefined) flags |= FLAG_SIGNAL_DEFAULT;
  if (fields.searchPath !== undefined) flags |= FLAG_SEARCH_PATH;
  if (fields.hostTerminalMaster !== undefined) flags |= FLAG_HOST_TERMINAL_MASTER;
  if (fields.hostPrograms !== undefined) flags |= FLAG_HOST_PROGRAMS;
  return flags;
}

function readSpawnOptionalFields(request: OwnerRequestBody): SpawnOptionalFields {
  const processKind = own(request, "processKind") as ProcessKind | undefined;
  const jobLifetime = own(request, "jobLifetime") as JobLifetime | undefined;
  const worker = own(request, "worker");
  const cgroup = own(request, "cgroup") as string | undefined;
  const stageActions = own(request, "stageActions");
  const stagePreopens = own(request, "stagePreopens");
  const pgroup = own(request, "pgroup");
  const setsid = own(request, "setsid");
  const exactDescriptors = own(request, "exactDescriptors");
  const observeStart = own(request, "observeStart");
  const signalMask = own(request, "signalMask");
  const signalDefault = own(request, "signalDefault");
  const searchPath = own(request, "searchPath") as string | undefined;
  if (stageActions !== undefined && !arrayIsArray(stageActions)) throw malformed();
  if (stagePreopens !== undefined && !arrayIsArray(stagePreopens)) throw malformed();
  if (pgroup !== undefined && (!isInteger(pgroup) || pgroup < 0 || pgroup > 0x7fffffff))
    throw malformed();
  if (setsid !== undefined && typeof setsid !== "boolean") throw malformed();
  if (exactDescriptors !== undefined && typeof exactDescriptors !== "boolean") throw malformed();
  if (observeStart !== undefined && typeof observeStart !== "boolean") throw malformed();
  if (searchPath !== undefined && typeof searchPath !== "string") throw malformed();
  const host = readHostOptionalFields(request);
  const fields: Omit<SpawnOptionalFields, "flags"> = {
    processKind,
    jobLifetime,
    worker,
    cgroup,
    stageActions: stageActions as readonly StageFileAction[] | undefined,
    stagePreopens: stagePreopens as readonly StagePreopenSpec[] | undefined,
    pgroup: pgroup as number | undefined,
    exactDescriptors,
    observeStart,
    signalMask,
    signalDefault,
    searchPath,
    hostTerminalMaster: host.hostTerminalMaster,
    hostPrograms: host.hostPrograms,
  };
  return { ...fields, flags: optionalSpawnFlags(fields, setsid, own(request, "launchData")) };
}

function writeOwnerBinding(writer: Writer, binding: OwnerWireBinding): void {
  const preopen = own(binding, "preopen") as string | undefined;
  const cloexec = own(binding, "cloexec");
  if (cloexec !== undefined && typeof cloexec !== "boolean") throw malformed();
  writer.u32((preopen === undefined ? 0 : FLAG_PREOPEN) | (cloexec === true ? FLAG_CLOEXEC : 0));
  writer.u32(binding.fd);
  writer.u32(binding.reference);
  writeRights(writer, binding.rightsBase);
  writeRights(writer, binding.rightsInheriting);
  if (preopen !== undefined) writer.string(preopen);
}

function writeBindingsAndTail(
  writer: Writer,
  request: OwnerRequestBody,
  optional: SpawnOptionalFields,
): void {
  writer.u32(request.bindings.length);
  for (let index = 0; index < request.bindings.length; index++)
    writeOwnerBinding(writer, request.bindings[index]!);
  writer.u32(request.resources.length);
  for (let index = 0; index < request.resources.length; index++)
    writeResource(writer, request.resources[index]!);
  if (optional.stageActions !== undefined) {
    writer.u32(optional.stageActions.length);
    for (let index = 0; index < optional.stageActions.length; index++)
      writeStageAction(writer, optional.stageActions[index]);
  }
  if (optional.stagePreopens !== undefined) {
    writer.u32(optional.stagePreopens.length);
    for (let index = 0; index < optional.stagePreopens.length; index++)
      writeStagePreopen(writer, optional.stagePreopens[index]);
  }
  if (optional.pgroup !== undefined) writer.i32(optional.pgroup);
  if (optional.signalMask !== undefined) writeStageRights(writer, optional.signalMask);
  if (optional.signalDefault !== undefined) writeStageRights(writer, optional.signalDefault);
  if (optional.searchPath !== undefined) writer.string(optional.searchPath);
  if (optional.hostTerminalMaster !== undefined) writer.u32(optional.hostTerminalMaster);
  if (optional.hostPrograms !== undefined) writer.u8(optional.hostPrograms === "guest" ? 1 : 0);
}

function writeSpawnPayload(writer: Writer, request: OwnerRequestBody): void {
  const optional = readSpawnOptionalFields(request);
  writer.u32(optional.flags);
  writer.string(request.executable);
  if (optional.processKind !== undefined) writer.u8(optional.processKind === "thread" ? 1 : 0);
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
  if (optional.jobLifetime !== undefined)
    writer.u8(optional.jobLifetime === "caller-fatal" ? 1 : 0);
  writer.u32(request.fds.length);
  for (let index = 0; index < request.fds.length; index++) {
    writer.i32(request.fds[index]!.child);
    writer.i32(request.fds[index]!.parent);
  }
  if (optional.worker !== undefined) writeValue(writer, optional.worker, 0);
  if (optional.cgroup !== undefined) writer.string(optional.cgroup);
  writeBindingsAndTail(writer, request, optional);
}

export function encodeOwnerRequest(request: OwnerRequestBody): Uint8Array {
  const writer = new Writer();
  writer.u8(REQUEST_VERSION);
  writer.u8(OwnerRequestKind.SPAWN);
  writeSpawnPayload(writer, request);
  return writer.finish();
}

/** Write fixed-frame `FORK_RESERVE` (2 bytes) directly into a preallocated scratch buffer. */
export function writeOwnerForkReserveFixed(scratch: Uint8Array): number {
  scratch[0] = REQUEST_VERSION;
  scratch[1] = OwnerRequestKind.FORK_RESERVE;
  return 2;
}

/** Write fixed-frame `FORK_CANCEL` (6 bytes) directly into a preallocated scratch buffer. */
export function writeOwnerForkCancelFixed(
  scratch: Uint8Array,
  view: DataView,
  reservationPid: number,
): number {
  if (!isInteger(reservationPid) || reservationPid <= 0 || reservationPid > 0x7fffffff)
    throw malformed();
  scratch[0] = REQUEST_VERSION;
  scratch[1] = OwnerRequestKind.FORK_CANCEL;
  dataViewSetUint32(view, 2, reservationPid >>> 0, true);
  return 6;
}

/** Write fixed-frame `FORK_EXIT` (14 bytes) directly into a preallocated scratch buffer. */
export function writeOwnerForkExitFixed(
  scratch: Uint8Array,
  view: DataView,
  reservationPid: number,
  outcomeKind: "exited" | "signaled",
  outcomeCode: number,
): number {
  if (!isInteger(reservationPid) || reservationPid <= 0 || reservationPid > 0x7fffffff)
    throw malformed();
  if (!isInteger(outcomeCode) || outcomeCode < 0 || outcomeCode > 0x7fffffff) throw malformed();
  scratch[0] = REQUEST_VERSION;
  scratch[1] = OwnerRequestKind.FORK_EXIT;
  dataViewSetUint32(view, 2, reservationPid >>> 0, true);
  dataViewSetUint32(
    view,
    6,
    outcomeKind === "signaled" ? ForkExitOutcomeKind.SIGNALED : ForkExitOutcomeKind.EXITED,
    true,
  );
  dataViewSetUint32(view, 10, outcomeCode >>> 0, true);
  return 14;
}

/** Encode a `FORK_EXEC` request carrying `reservationPid`, 24-byte signal masks, and spawn body. */
export function encodeOwnerForkExec(
  reservationPid: number,
  signals: OwnerForkSignalMasks,
  request: OwnerRequestBody,
): Uint8Array {
  if (!isInteger(reservationPid) || reservationPid <= 0 || reservationPid > 0x7fffffff)
    throw malformed();
  const writer = new Writer();
  writer.u8(REQUEST_VERSION);
  writer.u8(OwnerRequestKind.FORK_EXEC);
  writer.u32(reservationPid);
  writer.u64(signals.signalMask & MAX_U64);
  writer.u64(signals.signalIgnore & MAX_U64);
  writer.u64(signals.signalPending & MAX_U64);
  writeSpawnPayload(writer, request);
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

export function encodeOwnerSetpgid(pid: number, pgid: number): Uint8Array {
  const writer = new Writer();
  writer.u8(REQUEST_VERSION);
  writer.u8(OwnerRequestKind.SETPGID);
  writer.i32(pid);
  writer.i32(pgid);
  return writer.finish();
}

export function encodeOwnerSetsid(): Uint8Array {
  const writer = new Writer();
  writer.u8(REQUEST_VERSION);
  writer.u8(OwnerRequestKind.SETSID);
  return writer.finish();
}

export function encodeOwnerKillGroup(pgid: number, signal: number): Uint8Array {
  const writer = new Writer();
  writer.u8(REQUEST_VERSION);
  writer.u8(OwnerRequestKind.KILL_GROUP);
  writer.i32(pgid);
  writer.i32(signal);
  return writer.finish();
}

export function encodeOwnerSignalDisposition(signal: number, mode: number): Uint8Array {
  const writer = new Writer();
  writer.u8(REQUEST_VERSION);
  writer.u8(OwnerRequestKind.SIGNAL_DISPOSITION);
  writer.i32(signal);
  writer.i32(mode);
  return writer.finish();
}

export function encodeOwnerSignalMask(how: number, set?: bigint): Uint8Array {
  const writer = new Writer();
  writer.u8(REQUEST_VERSION);
  writer.u8(OwnerRequestKind.SIGNAL_MASK);
  writer.i32(how);
  writer.u8(set === undefined ? 0 : 1);
  if (set !== undefined) writer.u64(set);
  return writer.finish();
}

export function encodeOwnerDefaultStop(signal: number): Uint8Array {
  const writer = new Writer();
  writer.u8(REQUEST_VERSION);
  writer.u8(OwnerRequestKind.DEFAULT_STOP);
  writer.i32(signal);
  return writer.finish();
}

export function encodeOwnerStartStatus(pid: number): Uint8Array {
  const writer = new Writer();
  writer.u8(REQUEST_VERSION);
  writer.u8(OwnerRequestKind.START_STATUS);
  writer.i32(pid);
  return writer.finish();
}

export function encodeOwnerReleaseStartStatus(pid: number): Uint8Array {
  const writer = new Writer();
  writer.u8(REQUEST_VERSION);
  writer.u8(OwnerRequestKind.RELEASE_START_STATUS);
  writer.i32(pid);
  return writer.finish();
}

export {
  encodeOwnerTtyClose,
  encodeOwnerTtyIoctl,
  encodeOwnerTtyOpenCtty,
  encodeOwnerTtyOpenPeer,
  encodeOwnerTtyOpenSlave,
  encodeOwnerTtyOpenpt,
  encodeOwnerTtyRead,
  encodeOwnerTtyWrite,
} from "../tty/endpoint.ts";

/** Decode any versioned request frame from the owner's private copy. */
export function decodeOwnerRequestFrame(bytes: Uint8Array, length?: number): DecodedOwnerRequest {
  const frameLength = length ?? typedArrayByteLength(bytes);
  if (frameLength > OWNER_BODY_MAX_BYTES) throw tooBig();
  const reader = new Reader(bytes, frameLength);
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
    case OwnerRequestKind.SETPGID: {
      const pid = reader.i32();
      const pgid = reader.i32();
      reader.end();
      return { kind: OwnerRequestKind.SETPGID, pid, pgid };
    }
    case OwnerRequestKind.SETSID:
      reader.end();
      return { kind: OwnerRequestKind.SETSID };
    case OwnerRequestKind.KILL_GROUP: {
      const pgid = reader.i32();
      const signal = reader.i32();
      reader.end();
      return { kind: OwnerRequestKind.KILL_GROUP, pgid, signal };
    }
    case OwnerRequestKind.TTY_OPENPT: {
      const flags = reader.u32();
      reader.end();
      return { kind: OwnerRequestKind.TTY_OPENPT, flags };
    }
    case OwnerRequestKind.TTY_OPEN_PEER: {
      const masterEndpointId = reader.u32();
      const flags = reader.u32();
      reader.end();
      return { kind: OwnerRequestKind.TTY_OPEN_PEER, masterEndpointId, flags };
    }
    case OwnerRequestKind.TTY_READ: {
      const endpointId = reader.u32();
      const maxBytes = reader.u32();
      const flagsByte = reader.u8();
      if ((flagsByte & ~7) !== 0) throw malformed();
      reader.end();
      return {
        kind: OwnerRequestKind.TTY_READ,
        endpointId,
        maxBytes,
        nonBlock: (flagsByte & 1) !== 0,
        sigttinSuppressed: (flagsByte & 2) !== 0,
        sigttinHandled: (flagsByte & 4) !== 0,
      };
    }
    case OwnerRequestKind.TTY_WRITE: {
      const endpointId = reader.u32();
      const flagsByte = reader.u8();
      if ((flagsByte & ~7) !== 0) throw malformed();
      const data = reader.rawBytes();
      reader.end();
      return {
        kind: OwnerRequestKind.TTY_WRITE,
        endpointId,
        nonBlock: (flagsByte & 1) !== 0,
        sigttouSuppressed: (flagsByte & 2) !== 0,
        sigttouHandled: (flagsByte & 4) !== 0,
        bytes: data,
      };
    }
    case OwnerRequestKind.TTY_IOCTL: {
      const endpointId = reader.u32();
      const request = reader.u32();
      const argInt = reader.i32();
      const flagsByte = reader.u8();
      if ((flagsByte & ~3) !== 0) throw malformed();
      const payload = reader.rawBytes();
      reader.end();
      return {
        kind: OwnerRequestKind.TTY_IOCTL,
        endpointId,
        request,
        argInt,
        sigttouSuppressed: (flagsByte & 1) !== 0,
        sigttouHandled: (flagsByte & 2) !== 0,
        payload,
      };
    }
    case OwnerRequestKind.TTY_CLOSE: {
      const endpointId = reader.u32();
      reader.end();
      return { kind: OwnerRequestKind.TTY_CLOSE, endpointId };
    }
    case OwnerRequestKind.TTY_OPEN_SLAVE: {
      const slot = reader.u32();
      const generation = reader.u32();
      const flags = reader.u32();
      reader.end();
      return { kind: OwnerRequestKind.TTY_OPEN_SLAVE, slot, generation, flags };
    }
    case OwnerRequestKind.TTY_OPEN_CTTY: {
      const flags = reader.u32();
      reader.end();
      return { kind: OwnerRequestKind.TTY_OPEN_CTTY, flags };
    }
    case OwnerRequestKind.FORK_RESERVE:
      reader.end();
      return { kind: OwnerRequestKind.FORK_RESERVE };
    case OwnerRequestKind.FORK_CANCEL: {
      const reservationPid = reader.i32();
      if (reservationPid <= 0) throw malformed();
      reader.end();
      return { kind: OwnerRequestKind.FORK_CANCEL, reservationPid };
    }
    case OwnerRequestKind.FORK_EXIT: {
      const reservationPid = reader.i32();
      const outcomeKindWord = reader.u32();
      const outcomeCode = reader.i32();
      if (reservationPid <= 0 || outcomeCode < 0) throw malformed();
      if (
        outcomeKindWord !== ForkExitOutcomeKind.EXITED &&
        outcomeKindWord !== ForkExitOutcomeKind.SIGNALED
      )
        throw malformed();
      reader.end();
      return {
        kind: OwnerRequestKind.FORK_EXIT,
        reservationPid,
        outcomeKind: outcomeKindWord === ForkExitOutcomeKind.SIGNALED ? "signaled" : "exited",
        outcomeCode,
      };
    }
    case OwnerRequestKind.FORK_EXEC: {
      const reservationPid = reader.i32();
      if (reservationPid <= 0) throw malformed();
      const signalMask = reader.u64();
      const signalIgnore = reader.u64();
      const signalPending = reader.u64();
      return {
        kind: OwnerRequestKind.FORK_EXEC,
        reservationPid,
        signals: { signalMask, signalIgnore, signalPending },
        body: readSpawnBody(reader),
      };
    }
    case OwnerRequestKind.SIGNAL_DISPOSITION: {
      const signal = reader.i32();
      const mode = reader.i32();
      reader.end();
      return { kind: OwnerRequestKind.SIGNAL_DISPOSITION, signal, mode };
    }
    case OwnerRequestKind.SIGNAL_MASK: {
      const how = reader.i32();
      const hasSet = reader.u8();
      if (hasSet > 1) throw malformed();
      const set = hasSet === 1 ? reader.u64() : undefined;
      reader.end();
      return {
        kind: OwnerRequestKind.SIGNAL_MASK,
        how,
        ...(set === undefined ? {} : { set }),
      };
    }
    case OwnerRequestKind.DEFAULT_STOP: {
      const signal = reader.i32();
      reader.end();
      return { kind: OwnerRequestKind.DEFAULT_STOP, signal };
    }
    case OwnerRequestKind.START_STATUS: {
      const pid = reader.i32();
      reader.end();
      return { kind: OwnerRequestKind.START_STATUS, pid };
    }
    case OwnerRequestKind.RELEASE_START_STATUS: {
      const pid = reader.i32();
      reader.end();
      return { kind: OwnerRequestKind.RELEASE_START_STATUS, pid };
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

function readSpawnTail(
  reader: Reader,
  flags: number,
): Pick<
  OwnerRequestBody,
  | "exactDescriptors"
  | "observeStart"
  | "signalMask"
  | "signalDefault"
  | "stageActions"
  | "stagePreopens"
  | "searchPath"
  | "pgroup"
  | "setsid"
  | "hostTerminalMaster"
  | "hostPrograms"
> {
  let stageActions: StageFileAction[] | undefined;
  if (flags & FLAG_STAGE_ACTIONS) {
    stageActions = [];
    const actionCount = reader.count(5);
    for (let index = 0; index < actionCount; index++)
      arrayAppend(stageActions, readStageAction(reader));
  }
  let stagePreopens: StagePreopenSpec[] | undefined;
  if (flags & FLAG_STAGE_PREOPENS) {
    stagePreopens = [];
    const preopenCount = reader.count(5);
    for (let index = 0; index < preopenCount; index++)
      arrayAppend(stagePreopens, readStagePreopen(reader));
  }
  let pgroup: number | undefined;
  if (flags & FLAG_PGROUP) {
    pgroup = reader.i32();
    if (pgroup < 0) throw malformed();
  }
  const setsid = (flags & FLAG_SETSID) !== 0 ? true : undefined;
  const signalMask = flags & FLAG_SIGNAL_MASK ? reader.u64() : undefined;
  const signalDefault = flags & FLAG_SIGNAL_DEFAULT ? reader.u64() : undefined;
  const searchPath = flags & FLAG_SEARCH_PATH ? reader.string() : undefined;
  let hostTerminalMaster: number | undefined;
  if (flags & FLAG_HOST_TERMINAL_MASTER) {
    hostTerminalMaster = reader.u32();
    if (hostTerminalMaster === 0) throw malformed();
  }
  const hostPrograms =
    flags & FLAG_HOST_PROGRAMS ? readEnum(reader, "byte-backed", "guest") : undefined;
  return {
    ...(flags & FLAG_EXACT_DESCRIPTORS ? { exactDescriptors: true } : {}),
    ...(flags & FLAG_OBSERVE_START ? { observeStart: true } : {}),
    ...(signalMask === undefined ? {} : { signalMask }),
    ...(signalDefault === undefined ? {} : { signalDefault }),
    ...(stageActions === undefined ? {} : { stageActions }),
    ...(stagePreopens === undefined ? {} : { stagePreopens }),
    ...(searchPath === undefined ? {} : { searchPath }),
    ...(pgroup === undefined ? {} : { pgroup }),
    ...(setsid ? { setsid } : {}),
    ...(hostTerminalMaster === undefined ? {} : { hostTerminalMaster }),
    ...(hostPrograms === undefined ? {} : { hostPrograms }),
  };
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
  const tail = readSpawnTail(reader, flags);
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
    ...tail,
  };
}

function readEnum<A extends string, B extends string>(reader: Reader, zero: A, one: B): A | B {
  const value = reader.u8();
  if (value > 1) throw malformed();
  return value === 0 ? zero : one;
}

function readBinding(reader: Reader): OwnerWireBinding {
  const flags = reader.u32();
  if (flags & ~BINDING_FLAGS) throw malformed();
  const fd = reader.u32();
  const reference = reader.u32();
  const rightsBase = readRights(reader);
  const rightsInheriting = readRights(reader);
  const preopen = flags & FLAG_PREOPEN ? reader.string() : undefined;
  return {
    fd,
    reference,
    rightsBase,
    rightsInheriting,
    ...(preopen === undefined ? {} : { preopen }),
    ...(flags & FLAG_CLOEXEC ? { cloexec: true } : {}),
  };
}
