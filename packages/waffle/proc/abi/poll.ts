import {
  arrayAppend,
  isSharedArrayBuffer,
  SetConstructor,
  setAdd,
  setHas,
  typedArrayBuffer,
  typedArrayByteOffset,
  typedArrayLength,
} from "../intrinsics.ts";
import { type Descriptor, type DescriptorTable, type Stream } from "../../core/descriptors.js";
import type { FileSystem } from "../../core/filesystem.js";
import type { ProcessService } from "../abi.js";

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
      resource.kind !== "file" &&
      resource.kind !== "directory" &&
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
  if (stream.kind === "file" || stream.kind === "directory") return false;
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
  if (resource.kind === "file" || resource.kind === "directory") return false;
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
