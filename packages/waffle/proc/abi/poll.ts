import {
  arrayAppend,
  dataViewGetBigUint64,
  dataViewGetUint32,
  isSharedArrayBuffer,
  SetConstructor,
  setAdd,
  setHas,
  typedArrayBuffer,
  typedArrayByteOffset,
  typedArrayLength,
} from "../intrinsics.ts";
import {
  type Descriptor,
  type DescriptorTable,
  type Readiness,
  type Stream,
} from "../../core/descriptors.js";
import { objectFreeze } from "../intrinsics/core.js";
import { EFAULT, ENOSYS } from "../../core/control/errno.js";
import { RestartClass, type RestartClassValue } from "../../core/control/signal-restart.js";
import type { FileSystem } from "../../core/filesystem.js";
import { ProcessErrno } from "../types.js";
import type { ProcessService } from "../abi.js";
import { NodeKinds } from "../../core/node-kinds.js";

export const PollKind = {
  FD_READ: 0,
  FD_WRITE: 1,
  CHILD_EXIT: 2,
  FS_COMPLETION: 3,
  JOB_EMPTY: 4,
  RETIRED_EXEC_ACCESS: 5,
  CHILD_START: 6,
  FUTEX: 7,
  CHILD_STOP: 8,
  CHILD_CONTINUE: 9,
} as const;

function isDirectoryPollKind(kind: number): boolean {
  return (
    kind === PollKind.CHILD_EXIT ||
    kind === PollKind.JOB_EMPTY ||
    kind === PollKind.CHILD_START ||
    kind === PollKind.FUTEX ||
    kind === PollKind.CHILD_STOP ||
    kind === PollKind.CHILD_CONTINUE
  );
}

export type PollSubscription = { readonly kind: number; readonly id: number };
export type Subscription = { kind: number; id: number; userdata: bigint };
export type PollWatch = { readonly seen: Set<Stream>; readonly unregister: (() => void)[] };

export const READ_READY: Readiness = { readable: true, writable: false, hangup: false };
export const RW_READY: Readiness = { readable: true, writable: true, hangup: false };
export const NOT_READY: Readiness = { readable: false, writable: false, hangup: false };

export interface PollCapabilities {
  readonly futexReady: boolean;
  readonly childStopped: boolean;
  readonly childContinued: boolean;
}

export function validPollKind(kind: number, capabilities: PollCapabilities): boolean {
  if (
    !Number.isInteger(kind) ||
    kind < PollKind.FD_READ ||
    kind > PollKind.CHILD_CONTINUE ||
    kind === PollKind.RETIRED_EXEC_ACCESS
  )
    return false;
  if (kind === PollKind.FUTEX) return capabilities.futexReady;
  if (kind === PollKind.CHILD_STOP) return capabilities.childStopped;
  if (kind === PollKind.CHILD_CONTINUE) return capabilities.childContinued;
  return true;
}

function childModePollRejection(kind: number): number | undefined {
  if (
    kind === PollKind.CHILD_EXIT ||
    kind === PollKind.JOB_EMPTY ||
    kind === PollKind.CHILD_START ||
    kind === PollKind.CHILD_STOP ||
    kind === PollKind.CHILD_CONTINUE
  )
    return -ProcessErrno.CHILD;
  if (kind === PollKind.FS_COMPLETION || kind === PollKind.FUTEX) return -ENOSYS;
  return undefined;
}

export function parsePollSubscriptions(
  memoryByteLength: number,
  view: (ptr: number, length: number) => DataView,
  ptr: number,
  count: number,
  childMode: boolean,
  capabilities: PollCapabilities,
): Subscription[] | number {
  if (count > Math.floor(memoryByteLength / 16)) return -EFAULT;
  const input = view(ptr, count * 16);
  const subscriptions: Subscription[] = [];
  for (let index = 0; index < count; index++) {
    const at = index * 16;
    const sub: Subscription = {
      kind: dataViewGetUint32(input, at, true),
      id: dataViewGetUint32(input, at + 4, true),
      userdata: dataViewGetBigUint64(input, at + 8, true),
    };
    if (childMode) {
      const rejected = childModePollRejection(sub.kind);
      if (rejected !== undefined) return rejected;
    }
    if (!validPollKind(sub.kind, capabilities)) return -ProcessErrno.INVAL;
    subscriptions.push(sub);
  }
  return subscriptions;
}

/** Blocking child-wait polls (`waitpid`) use `SYS` (`SA_RESTART`), whereas generic poll is `NOHAND`. */
export function pollRestartClass(
  subscriptions: readonly Subscription[],
  timeout: number,
): RestartClassValue {
  if (timeout !== -1 || subscriptions.length === 0) return RestartClass.NOHAND;
  for (let i = 0; i < subscriptions.length; i++) {
    const kind = subscriptions[i]!.kind;
    if (
      kind !== PollKind.CHILD_EXIT &&
      kind !== PollKind.CHILD_STOP &&
      kind !== PollKind.CHILD_CONTINUE
    ) {
      return RestartClass.NOHAND;
    }
  }
  return RestartClass.SYS;
}

/** What a filesystem-backed subscription is waiting on: nothing, an in-flight read or write, or a file. */
export const FilesystemWait = objectFreeze({
  PENDING: "pending",
  FILE: "file",
  NONE: "none",
} as const);
export type FilesystemWait = (typeof FilesystemWait)[keyof typeof FilesystemWait];

export interface PollScanCallbacks {
  checkFatal(): void;
  readiness(sub: Subscription, timeout: number): Readiness | null;
  pollFilesystemWait(sub: Subscription): FilesystemWait;
}

export function scanPollSubscriptions(
  subscriptions: readonly Subscription[],
  timeout: number,
  hasFsSignal: boolean,
  callbacks: PollScanCallbacks,
): {
  ready: { sub: Subscription; flags: number }[];
  waitOnFs: boolean;
  sawFile: boolean;
  allFs: boolean;
} {
  const ready: { sub: Subscription; flags: number }[] = [];
  let waitOnFs = false;
  let sawFile = false;
  let allFs = subscriptions.length > 0;
  for (const sub of subscriptions) {
    callbacks.checkFatal();
    const state = callbacks.readiness(sub, timeout);
    callbacks.checkFatal();
    if (
      state &&
      ((sub.kind === PollKind.FD_WRITE ? state.writable : state.readable) ||
        state.hangup ||
        state.error)
    ) {
      ready.push({ sub, flags: state.hangup ? 1 : 0 });
      continue;
    }
    if (!hasFsSignal) continue;
    const fsWait = callbacks.pollFilesystemWait(sub);
    if (fsWait === FilesystemWait.NONE) allFs = false;
    else if (fsWait === FilesystemWait.PENDING) {
      waitOnFs = true;
      sawFile = true;
    } else sawFile = true;
  }
  return { ready, waitOnFs, sawFile, allFs };
}

export interface PollWakeRegistration {
  readonly wake: Int32Array | undefined;
  readonly covered: boolean;
  dispose(): void;
}

interface NonblockingStream extends Stream {
  readonly notification?: Int32Array;
  registerWake?(wake: Int32Array): (() => void) | void;
}

interface CleanupResult {
  readonly failed: boolean;
  readonly error: unknown;
}

function invokeCleanup(cleanup: () => void): CleanupResult {
  try {
    cleanup();
    return { failed: false, error: undefined };
  } catch (error) {
    return { failed: true, error };
  }
}

export function releasePollWakes(unregister: (() => void)[]): CleanupResult {
  let failed = false;
  let firstError: unknown;
  for (let index = unregister.length - 1; index >= 0; index--) {
    const result = invokeCleanup(unregister[index]!);
    if (!result.failed || failed) continue;
    failed = true;
    firstError = result.error;
  }
  unregister.length = 0;
  return { failed, error: firstError };
}

export function sameWord(first: Int32Array | undefined, second: Int32Array): boolean {
  return (
    first !== undefined &&
    typedArrayBuffer(first) === typedArrayBuffer(second) &&
    typedArrayByteOffset(first) === typedArrayByteOffset(second) &&
    typedArrayLength(first) === 1
  );
}

export function validWakeWord(word: Int32Array | undefined): Int32Array | undefined {
  return word && isSharedArrayBuffer(typedArrayBuffer(word)) && typedArrayLength(word) === 1
    ? word
    : undefined;
}

export interface PollWakeContext {
  readonly pid: number;
  readonly service: ProcessService;
  readonly fs: FileSystem;
  readonly descriptors: DescriptorTable;
  readonly wake?: Int32Array;
  readonly park?: Int32Array;
  readonly pollRight: bigint;
  descriptor(fd: number, rights: bigint): Descriptor;
}

export function selectPollWake(
  ctx: PollWakeContext,
  subscriptions: readonly PollSubscription[],
): Int32Array | undefined {
  const dirWake = ctx.wake;
  const park = ctx.park;
  if (!park) return dirWake;
  if (!dirWake) return park;
  for (let i = 0; i < subscriptions.length; i++) {
    const sub = subscriptions[i]!;
    if (isDirectoryPollKind(sub.kind)) return dirWake;
    if (sub.kind !== PollKind.FD_READ && sub.kind !== PollKind.FD_WRITE) continue;
    const resource = ctx.descriptors.get(sub.id >>> 0)?.resource;
    if (
      resource &&
      resource.kind !== NodeKinds.FILE &&
      resource.kind !== NodeKinds.DIRECTORY &&
      sameWord(resource.notification, dirWake)
    )
      return dirWake;
  }
  return park;
}

export function sharedPollSource(
  ctx: PollWakeContext,
  sub: PollSubscription,
  wake: Int32Array | undefined,
): boolean {
  if (!wake || sub.kind === PollKind.FS_COMPLETION) return false;
  if (isDirectoryPollKind(sub.kind)) return sameWord(ctx.service.wake, wake);
  const stream = ctx.descriptor(sub.id, ctx.pollRight).resource;
  if (stream.kind === NodeKinds.FILE || stream.kind === NodeKinds.DIRECTORY) return false;
  return sameWord(stream.notification, wake);
}

function registerWatchPollWake(
  ctx: PollWakeContext,
  directory: boolean,
  usingPark: boolean,
  unregister: (() => void)[],
  armWatchKicks: (() => void)[],
): boolean {
  if (ctx.service.filesystemReady) return false;
  const armWatchKick = ctx.fs.watches?.armWatchKick;
  if (!armWatchKick) return false;
  if (usingPark) return true;
  if (!directory) return false;
  if (armWatchKicks.length === 0) {
    let disarm = armWatchKick();
    arrayAppend(unregister, () => disarm());
    arrayAppend(armWatchKicks, () => {
      disarm = armWatchKick();
    });
  }
  return true;
}

function registerOnePollWake(
  ctx: PollWakeContext,
  sub: PollSubscription,
  wake: Int32Array,
  directory: boolean,
  usingPark: boolean,
  unregister: (() => void)[],
  resources: Set<Stream>,
  notified: Set<Stream>,
  armWatchKicks: (() => void)[],
): boolean {
  if (
    sub.kind === PollKind.CHILD_EXIT ||
    sub.kind === PollKind.FUTEX ||
    sub.kind === PollKind.CHILD_STOP ||
    sub.kind === PollKind.CHILD_CONTINUE
  )
    return directory;
  if (sub.kind === PollKind.FS_COMPLETION)
    return registerWatchPollWake(ctx, directory, usingPark, unregister, armWatchKicks);
  if (sub.kind === PollKind.JOB_EMPTY || sub.kind === PollKind.CHILD_START) {
    if (directory) return true;
    const release =
      sub.kind === PollKind.JOB_EMPTY
        ? ctx.service.registerJobWake?.(ctx.pid, sub.id, wake)
        : ctx.service.registerChildStartWake?.(ctx.pid, sub.id, wake);
    if (!release) return false;
    arrayAppend(unregister, release);
    return true;
  }
  const resource = ctx.descriptor(sub.id, ctx.pollRight).resource;
  if (resource.kind === NodeKinds.FILE || resource.kind === NodeKinds.DIRECTORY) return false;
  if (setHas(notified, resource)) return true;
  if (setHas(resources, resource)) return false;
  setAdd(resources, resource);
  const stream: NonblockingStream = resource;
  const shared = sameWord(stream.notification, wake);
  const release = stream.registerWake?.(wake);
  if (release) arrayAppend(unregister, release);
  if (!shared && !release) return false;
  setAdd(notified, resource);
  return true;
}

export function registerPollWakes(
  ctx: PollWakeContext,
  subscriptions: readonly PollSubscription[],
  wake: Int32Array | undefined,
  unregister: (() => void)[],
  armWatchKicks: (() => void)[] = [],
): boolean {
  if (!wake) return false;
  const directory = sameWord(ctx.service.wake, wake);
  const usingPark = ctx.park !== undefined && sameWord(ctx.park, wake);
  let fullyNotified = directory || usingPark;
  const resources = new SetConstructor<Stream>();
  const notified = new SetConstructor<Stream>();
  for (let i = 0; i < subscriptions.length; i++) {
    const covered = registerOnePollWake(
      ctx,
      subscriptions[i]!,
      wake,
      directory,
      usingPark,
      unregister,
      resources,
      notified,
      armWatchKicks,
    );
    if (!covered) fullyNotified = false;
  }
  return fullyNotified;
}
