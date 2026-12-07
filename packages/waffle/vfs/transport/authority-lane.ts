import { Errno, VfsErrnoError } from "../errno.js";
import type {
  StageContextResult,
  StageFileAction,
  StagePreopenSpec,
  StageVfsEntry,
} from "../kernel/process-table.js";
import type { OpenOptions } from "../types.js";
import { decodeOpenOptions } from "./dispatcher-state.js";
import {
  AuthorityOpcode,
  LANE_PAYLOAD_BYTES,
  MAX_SPAWN_FDS,
  OpenFlagBit,
  StageContextFlagBit,
} from "./lane-layout.js";

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

const StageActionTag = {
  OPEN: 1,
  CLOSE: 2,
  DUP2: 3,
  CHDIR: 4,
  FCHDIR: 5,
  CLOSEFROM: 6,
} as const;

/** Requests an authority lane may make, as the kernel's spawn host serves them. */
export type AuthorityRequest =
  | {
      readonly type: "spawnFds";
      readonly parentPid: number;
      readonly childPid: number;
      readonly fds: readonly number[];
    }
  | {
      readonly type: "exitProcess";
      readonly pid: number;
      readonly retiresChildContextKey?: bigint;
    }
  | {
      readonly type: "stageContext";
      readonly parentPid?: number;
      readonly parentContextKey?: bigint;
      readonly childPid: number;
      readonly taskPid?: number;
      readonly sameTask: boolean;
      readonly dropCloexec: boolean;
      readonly actions: readonly StageFileAction[];
      readonly preopens: readonly StagePreopenSpec[];
    }
  | {
      readonly type: "retireContext";
      readonly pid?: number;
      readonly contextKey?: bigint;
    }
  | {
      readonly type: "forkEnterChild";
      readonly parentLaneId: number;
      readonly childPid: number;
      readonly childTaskPid: number;
    }
  | {
      readonly type: "forkExitChild";
      readonly parentLaneId: number;
      readonly childContextKey: bigint;
      readonly mode: "exit" | "exec-commit";
    };

/** Serves an authority lane's request. */
export type AuthorityServer = (request: AuthorityRequest) => Promise<unknown>;

/** The fields of a published frame an authority request reads. */
interface AuthorityFrame {
  readonly opcode: number;
  readonly flags: number;
  readonly arg0: bigint;
  readonly arg1: bigint;
  readonly arg2: bigint;
  readonly frameLen: number;
  readonly payload: Uint8Array;
}

export interface AuthorityFrameResult {
  readonly res: bigint;
  /** Number of reply bytes written into the lane payload buffer. */
  readonly replyBytes: number;
}

function encodeOpenFlags(options: OpenOptions, cloexec: boolean, nonBlock: boolean): number {
  let flags = 0;
  if (options.access === "search") flags |= OpenFlagBit.SEARCH;
  else if (options.access === "readwrite") flags |= OpenFlagBit.READ | OpenFlagBit.WRITE;
  else if (options.access === "write") flags |= OpenFlagBit.WRITE;
  else flags |= OpenFlagBit.READ;
  if (options.create) flags |= OpenFlagBit.CREATE;
  if (options.exclusive) flags |= OpenFlagBit.EXCLUSIVE;
  if (options.truncate) flags |= OpenFlagBit.TRUNCATE;
  if (options.append) flags |= OpenFlagBit.APPEND;
  if (options.noFollow) flags |= OpenFlagBit.NOFOLLOW;
  if (options.sync) flags |= OpenFlagBit.SYNC;
  if (options.directory) flags |= OpenFlagBit.DIRECTORY;
  if (cloexec) flags |= OpenFlagBit.CLOEXEC;
  if (nonBlock) flags |= OpenFlagBit.NONBLOCK;
  return flags;
}

function decodeOpenFlags(
  flags: number,
  mode: number,
): {
  readonly options: OpenOptions;
  readonly cloexec: boolean;
  readonly nonBlock: boolean;
} {
  return {
    options: decodeOpenOptions(flags, mode),
    cloexec: (flags & OpenFlagBit.CLOEXEC) !== 0,
    nonBlock: (flags & OpenFlagBit.NONBLOCK) !== 0,
  };
}

class BinaryCursor {
  offset = 0;
  readonly view: DataView;
  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  requireWrite(need: number): void {
    if (this.offset + need > this.bytes.byteLength) {
      throw new VfsErrnoError(Errno.E2BIG, "STAGE_CONTEXT payload exceeds lane buffer");
    }
  }
  requireRead(need: number): void {
    if (this.offset + need > this.bytes.byteLength) {
      throw new VfsErrnoError(Errno.EINVAL, "Malformed STAGE_CONTEXT payload");
    }
  }
  writeU8(v: number): void {
    this.requireWrite(1);
    this.bytes[this.offset++] = v & 0xff;
  }
  writeU16(v: number): void {
    this.requireWrite(2);
    this.view.setUint16(this.offset, v, true);
    this.offset += 2;
  }
  writeI32(v: number): void {
    this.requireWrite(4);
    this.view.setInt32(this.offset, v, true);
    this.offset += 4;
  }
  writeU32(v: number): void {
    this.requireWrite(4);
    this.view.setUint32(this.offset, v >>> 0, true);
    this.offset += 4;
  }
  writeU64(v: bigint): void {
    if (v < 0n || v > 0xffff_ffff_ffff_ffffn) {
      throw new VfsErrnoError(Errno.EINVAL, "STAGE_CONTEXT rights out of range");
    }
    this.requireWrite(8);
    this.view.setBigUint64(this.offset, v, true);
    this.offset += 8;
  }
  writeString(value: string): void {
    const encoded = utf8Encoder.encode(value);
    if (encoded.byteLength > 0xffff) {
      throw new VfsErrnoError(Errno.ENAMETOOLONG, "STAGE_CONTEXT path exceeds u16 length");
    }
    this.writeU16(encoded.byteLength);
    this.requireWrite(encoded.byteLength);
    this.bytes.set(encoded, this.offset);
    this.offset += encoded.byteLength;
  }
  readU8(): number {
    this.requireRead(1);
    return this.bytes[this.offset++]!;
  }
  readU16(): number {
    this.requireRead(2);
    const value = this.view.getUint16(this.offset, true);
    this.offset += 2;
    return value;
  }
  readI32(): number {
    this.requireRead(4);
    const value = this.view.getInt32(this.offset, true);
    this.offset += 4;
    return value;
  }
  readU32(): number {
    this.requireRead(4);
    const value = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return value;
  }
  readU64(): bigint {
    this.requireRead(8);
    const value = this.view.getBigUint64(this.offset, true);
    this.offset += 8;
    return value;
  }
  readString(): string {
    const len = this.readU16();
    this.requireRead(len);
    const slice = this.bytes.subarray(this.offset, this.offset + len);
    this.offset += len;
    return utf8Decoder.decode(slice);
  }
}

/** Encode ordered `STAGE_CONTEXT` actions and implicit preopens into `out`; returns byte length. */
export function encodeStageContextPayload(
  actions: readonly StageFileAction[],
  preopens: readonly StagePreopenSpec[],
  out: Uint8Array,
): number {
  if (actions.length > 0xffff || preopens.length > MAX_SPAWN_FDS) {
    throw new VfsErrnoError(Errno.E2BIG, "Too many STAGE_CONTEXT actions or preopens");
  }
  const cursor = new BinaryCursor(out);
  cursor.writeU16(actions.length);
  cursor.writeU16(preopens.length);
  for (let i = 0; i < actions.length; i++) {
    writeStageAction(cursor, actions[i]!);
  }
  for (let i = 0; i < preopens.length; i++) {
    const spec = preopens[i]!;
    cursor.writeI32(spec.minFd ?? 3);
    const hasRights = spec.rights !== undefined;
    cursor.writeU8(hasRights ? 1 : 0);
    if (hasRights) cursor.writeU64(spec.rights);
    cursor.writeString(spec.path);
  }
  return cursor.offset;
}

function writeOptionalRootFd(cursor: BinaryCursor, rootFd: number | undefined): void {
  const hasRootFd = rootFd !== undefined;
  cursor.writeU8(hasRootFd ? 1 : 0);
  if (hasRootFd) cursor.writeI32(rootFd);
}

function readOptionalRootFd(cursor: BinaryCursor): number | undefined {
  const hasRootFd = cursor.readU8();
  if (hasRootFd > 1) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid STAGE_CONTEXT rootFd flag ${hasRootFd}`);
  }
  return hasRootFd === 1 ? cursor.readI32() : undefined;
}

function writeStageAction(cursor: BinaryCursor, action: StageFileAction): void {
  switch (action.kind) {
    case "open": {
      cursor.writeU8(StageActionTag.OPEN);
      cursor.writeI32(action.targetFd);
      cursor.writeU32(encodeOpenFlags(action.options, action.cloexec, action.nonBlock));
      cursor.writeU32(action.options.mode ?? 0o666);
      const hasRights = action.rights !== undefined;
      cursor.writeU8(hasRights ? 1 : 0);
      if (hasRights) cursor.writeU64(action.rights);
      writeOptionalRootFd(cursor, action.rootFd);
      cursor.writeString(action.path);
      return;
    }
    case "close":
      cursor.writeU8(StageActionTag.CLOSE);
      cursor.writeI32(action.fd);
      return;
    case "dup2":
      cursor.writeU8(StageActionTag.DUP2);
      cursor.writeI32(action.oldFd);
      cursor.writeI32(action.newFd);
      return;
    case "chdir":
      cursor.writeU8(StageActionTag.CHDIR);
      writeOptionalRootFd(cursor, action.rootFd);
      cursor.writeString(action.path);
      return;
    case "fchdir":
      cursor.writeU8(StageActionTag.FCHDIR);
      cursor.writeI32(action.fd);
      writeOptionalRootFd(cursor, action.rootFd);
      return;
    case "closefrom":
      cursor.writeU8(StageActionTag.CLOSEFROM);
      cursor.writeI32(action.lowFd);
      return;
  }
}

function readStageAction(cursor: BinaryCursor): StageFileAction {
  const tag = cursor.readU8();
  switch (tag) {
    case StageActionTag.OPEN: {
      const targetFd = cursor.readI32();
      const flags = cursor.readU32();
      const mode = cursor.readU32();
      const hasRights = cursor.readU8();
      if (hasRights > 1) {
        throw new VfsErrnoError(
          Errno.EINVAL,
          `Invalid STAGE_CONTEXT open rights flag ${hasRights}`,
        );
      }
      const rights = hasRights === 1 ? cursor.readU64() : undefined;
      const rootFd = readOptionalRootFd(cursor);
      const path = cursor.readString();
      const decoded = decodeOpenFlags(flags, mode);
      return {
        kind: "open",
        targetFd,
        path,
        options: decoded.options,
        cloexec: decoded.cloexec,
        nonBlock: decoded.nonBlock,
        ...(rights !== undefined ? { rights } : {}),
        ...(rootFd !== undefined ? { rootFd } : {}),
      };
    }
    case StageActionTag.CLOSE:
      return { kind: "close", fd: cursor.readI32() };
    case StageActionTag.DUP2:
      return { kind: "dup2", oldFd: cursor.readI32(), newFd: cursor.readI32() };
    case StageActionTag.CHDIR: {
      const rootFd = readOptionalRootFd(cursor);
      const path = cursor.readString();
      return { kind: "chdir", path, ...(rootFd !== undefined ? { rootFd } : {}) };
    }
    case StageActionTag.FCHDIR: {
      const fd = cursor.readI32();
      const rootFd = readOptionalRootFd(cursor);
      return { kind: "fchdir", fd, ...(rootFd !== undefined ? { rootFd } : {}) };
    }
    case StageActionTag.CLOSEFROM:
      return { kind: "closefrom", lowFd: cursor.readI32() };
    default:
      throw new VfsErrnoError(Errno.EINVAL, `Unknown STAGE_CONTEXT action tag ${tag}`);
  }
}

function decodeStageContextPayload(payload: Uint8Array): {
  readonly actions: StageFileAction[];
  readonly preopens: StagePreopenSpec[];
} {
  if (payload.byteLength === 0) return { actions: [], preopens: [] };
  if (payload.byteLength > LANE_PAYLOAD_BYTES) {
    throw new VfsErrnoError(Errno.E2BIG, "STAGE_CONTEXT payload exceeds lane buffer");
  }
  const cursor = new BinaryCursor(payload);
  const actionCount = cursor.readU16();
  const preopenCount = cursor.readU16();
  if (preopenCount > MAX_SPAWN_FDS) {
    throw new VfsErrnoError(Errno.E2BIG, "Too many STAGE_CONTEXT preopens");
  }
  const actions: StageFileAction[] = [];
  for (let i = 0; i < actionCount; i++) {
    actions.push(readStageAction(cursor));
  }
  const preopens: StagePreopenSpec[] = [];
  for (let i = 0; i < preopenCount; i++) {
    const minFd = cursor.readI32();
    const hasRights = cursor.readU8();
    if (hasRights > 1) {
      throw new VfsErrnoError(
        Errno.EINVAL,
        `Invalid STAGE_CONTEXT preopen rights flag ${hasRights}`,
      );
    }
    const rights = hasRights === 1 ? cursor.readU64() : undefined;
    const path = cursor.readString();
    preopens.push({
      path,
      minFd,
      ...(rights !== undefined ? { rights } : {}),
    });
  }
  if (cursor.offset !== payload.byteLength) {
    throw new VfsErrnoError(Errno.EINVAL, "Trailing bytes in STAGE_CONTEXT payload");
  }
  return { actions, preopens };
}

/** Encode `STAGE_CONTEXT` reply (`preopenFds` + final `vfsEntries` + optional `stagedCwd`) into `out`. */
function encodeStageContextReply(
  preopenFds: readonly number[],
  vfsEntries: readonly StageVfsEntry[],
  stagedCwd: string | undefined,
  out: Uint8Array,
): number {
  if (preopenFds.length > MAX_SPAWN_FDS || vfsEntries.length > 0xffff) {
    throw new VfsErrnoError(Errno.E2BIG, "STAGE_CONTEXT reply exceeds wire bounds");
  }
  const cursor = new BinaryCursor(out);
  cursor.writeU16(preopenFds.length);
  cursor.writeU16(vfsEntries.length);
  for (let i = 0; i < preopenFds.length; i++) {
    cursor.writeI32(preopenFds[i]!);
  }
  for (let i = 0; i < vfsEntries.length; i++) {
    const entry = vfsEntries[i]!;
    cursor.writeI32(entry.fd);
    cursor.writeU8(entry.resource === "directory" ? 1 : 0);
    cursor.writeU64(entry.rights);
  }
  const hasCwd = stagedCwd !== undefined;
  cursor.writeU8(hasCwd ? 1 : 0);
  if (hasCwd) cursor.writeString(stagedCwd);
  return cursor.offset;
}

/** Decode `STAGE_CONTEXT` reply payload (`preopenFds` + final `vfsEntries` + optional `stagedCwd`). */
export function decodeStageContextReply(payload: Uint8Array): {
  readonly preopenFds: number[];
  readonly vfsEntries: StageVfsEntry[];
  readonly stagedCwd?: string;
} {
  if (payload.byteLength === 0) return { preopenFds: [], vfsEntries: [] };
  const cursor = new BinaryCursor(payload);
  const preopenCount = cursor.readU16();
  const vfsCount = cursor.readU16();
  if (preopenCount > MAX_SPAWN_FDS) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid STAGE_CONTEXT reply preopen count");
  }
  const preopenFds: number[] = [];
  for (let i = 0; i < preopenCount; i++) {
    preopenFds.push(cursor.readI32());
  }
  const vfsEntries: StageVfsEntry[] = [];
  for (let i = 0; i < vfsCount; i++) {
    const fd = cursor.readI32();
    const isDir = cursor.readU8();
    if (isDir > 1) {
      throw new VfsErrnoError(Errno.EINVAL, `Invalid STAGE_CONTEXT reply resource flag ${isDir}`);
    }
    const rights = cursor.readU64();
    vfsEntries.push({
      fd,
      resource: isDir === 1 ? "directory" : "file",
      rights,
    });
  }
  const hasCwd = cursor.readU8();
  if (hasCwd > 1) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid STAGE_CONTEXT reply cwd flag ${hasCwd}`);
  }
  const stagedCwd = hasCwd === 1 ? cursor.readString() : undefined;
  if (cursor.offset !== payload.byteLength) {
    throw new VfsErrnoError(Errno.EINVAL, "Trailing bytes in STAGE_CONTEXT reply");
  }
  return { preopenFds, vfsEntries, ...(stagedCwd === undefined ? {} : { stagedCwd }) };
}

/**
 * Decode and serve one authority-lane frame. Non-authority opcodes are refused with EBADF, and
 * malformed or oversized frames are refused before `serve` runs.
 */
export async function serveAuthorityFrame(
  serve: AuthorityServer,
  frame: AuthorityFrame,
  reply: Int32Array,
  replyPayload: Uint8Array,
): Promise<AuthorityFrameResult> {
  switch (frame.opcode) {
    case AuthorityOpcode.EXIT_PROCESS:
      await serve({ type: "exitProcess", pid: Number(frame.arg0) });
      return { res: 0n, replyBytes: 0 };
    case AuthorityOpcode.SPAWN_FDS: {
      const count = frame.frameLen / 4;
      if (!Number.isInteger(count)) throw new VfsErrnoError(Errno.EINVAL, "Malformed SPAWN_FDS");
      // Checked before anything changes: the reply must fit the payload too.
      if (count > MAX_SPAWN_FDS) throw new VfsErrnoError(Errno.E2BIG, "Too many SPAWN_FDS fds");
      const { payload } = frame;
      const fds = Array.from(new Int32Array(payload.buffer, payload.byteOffset, count));
      const parentPid = Number(frame.arg0);
      const childPid = Number(frame.arg1);
      const cloned = (await serve({ type: "spawnFds", parentPid, childPid, fds })) as number[];
      reply.set(cloned);
      return { res: BigInt(count), replyBytes: count * 4 };
    }
    case AuthorityOpcode.STAGE_CONTEXT: {
      const { actions, preopens } = decodeStageContextPayload(frame.payload);
      const byContextKey = (frame.flags & StageContextFlagBit.BY_CONTEXT_KEY) !== 0;
      const sameTask = (frame.flags & StageContextFlagBit.SAME_TASK) !== 0;
      const dropCloexec = (frame.flags & StageContextFlagBit.DROP_CLOEXEC) !== 0;
      const childPid = Number(frame.arg1 & 0xffff_ffffn);
      const taskPid = Number((frame.arg1 >> 32n) & 0xffff_ffffn);
      const staged = (await serve({
        type: "stageContext",
        ...(byContextKey ? { parentContextKey: frame.arg0 } : { parentPid: Number(frame.arg0) }),
        childPid,
        ...(taskPid !== 0 ? { taskPid } : {}),
        sameTask,
        dropCloexec,
        actions,
        preopens,
      })) as StageContextResult;
      const replyBytes = encodeStageContextReply(
        staged.preopenFds,
        staged.vfsEntries,
        staged.stagedCwd,
        replyPayload,
      );
      return { res: staged.childContextKey, replyBytes };
    }
    case AuthorityOpcode.RETIRE_CONTEXT: {
      const pid = Number(frame.arg0);
      await serve(
        pid !== 0
          ? { type: "retireContext", pid }
          : { type: "retireContext", contextKey: frame.arg1 },
      );
      return { res: 0n, replyBytes: 0 };
    }
    case AuthorityOpcode.FORK_ENTER_CHILD: {
      const childContextKey = (await serve({
        type: "forkEnterChild",
        parentLaneId: Number(frame.arg0),
        childPid: Number(frame.arg1),
        childTaskPid: Number(frame.arg2),
      })) as bigint;
      return { res: childContextKey, replyBytes: 0 };
    }
    case AuthorityOpcode.FORK_EXIT_CHILD: {
      const modeVal = Number(frame.arg2);
      if (modeVal !== 0 && modeVal !== 1) {
        throw new VfsErrnoError(Errno.EINVAL, `Invalid FORK_EXIT_CHILD mode ${modeVal}`);
      }
      await serve({
        type: "forkExitChild",
        parentLaneId: Number(frame.arg0),
        childContextKey: frame.arg1,
        mode: modeVal === 1 ? "exec-commit" : "exit",
      });
      return { res: 0n, replyBytes: 0 };
    }
    default:
      throw new VfsErrnoError(Errno.EBADF, "An authority lane may only run authority opcodes");
  }
}
