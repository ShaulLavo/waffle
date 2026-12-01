import type { ResolvedPath } from "../../core/index.js";
import type { CooperativePathLease, WatchBatch } from "../../core/filesystem.js";
import type { MemoryBackendSharedRoot } from "../backend.js";
import { IndexedDBStorage } from "../indexeddb.js";
import type { MemoryBudget } from "../shared/memory-budget.js";
import { OpfsStorage } from "../opfs.js";
import { FilesystemError } from "../protocol.js";
import { WRITE_FILE_DURABLE } from "../durable-write.js";
import type { RuntimeStartupObserver } from "../startup.js";
import type { StorageBackend } from "../storage.js";
import type { HeldWatchBatch } from "../watch/watch-subscriptions.js";
import {
  attachClaimPrefix,
  type BroadcastChannelLike,
  type ControlMessage,
  type LockManagerLike,
  type MultiTabImplementation,
  type MultiTabTimings,
  type PeerMessage,
  type WireResolveResult,
} from "./protocol.js";

export const MUTATION_OPS = new Set([
  "preopen",
  "write",
  "append",
  "resize",
  "setTimes",
  "setMode",
  "create",
  "symlink",
  "link",
  "removePath",
  "rename",
  "writeFile",
  WRITE_FILE_DURABLE,
  "mkdirp",
  "remove",
  "move",
  "grow",
]);

export type PeerFileRead =
  | { readonly operation: "readFile"; readonly path: string; readonly maxBytes?: number }
  | {
      readonly operation: "rootedReadFile";
      readonly path: string;
      readonly binding: import("../rooted.js").RootedFilesystemBinding;
      readonly follow: boolean;
    };

export function guardedResolve(operation: string, args: readonly unknown[]): boolean {
  return operation === "resolve" && typeof args[3] === "object";
}

export interface GuardedLookup {
  lease?: CooperativePathLease;
}

export type GuardedInode<Handle> = Omit<ResolvedPath, "parent" | "node"> & {
  kind: "inode";
  parent?: Handle;
  node?: Handle;
};

export function returnedPinTokens(value: unknown): Set<number> {
  const pins = new Set<number>();
  if (!value || typeof value !== "object") return pins;
  const { parent, node } = value as Partial<WireResolveResult>;
  for (const handle of [parent, node]) {
    if (handle && Number.isSafeInteger(handle.pinToken) && handle.pinToken >= 0)
      pins.add(handle.pinToken);
  }
  return pins;
}

export const UNSUPPORTED_ATTACH_OPS = new Set([
  "bindSocket",
  "bindSocketPath",
  "unbindSocket",
  "connectSocket",
  "walkOpen",
  "walkPage",
  "walkRelease",
  "walkClose",
  "stageWrite",
]);

export interface MultiTabTestHooks {
  onControlSend?(message: ControlMessage): boolean | void;
  onPeerSend?(peerId: string, message: PeerMessage): boolean | void;
  beforeLeaseCheck?(attemptId: string): Promise<void> | void;
  afterLeaseCheck?(attemptId: string): Promise<void> | void;
  beforeCutoverBarrier?(attemptId: string): Promise<void> | void;
  beforeReadFileHydrate?(path: string, fileId: bigint): Promise<void> | void;
  afterReadFilePrepare?(path: string, fileId: bigint): Promise<void> | void;
  beforeHostReplyPublish?(op: string, reqId: number): Promise<void> | void;
  beforeRecoveryReadonlyCheck?(): Promise<void> | void;
  beforeRecoverySteal?(): Promise<void> | void;
  afterOpfsAbortBrokerCheck?(attempt: number): Promise<void> | void;
  beforeCooperativeFlush?(attemptId: string): Promise<void> | void;
  beforeCooperativeRestoreRenewal?(attemptId: string, attempt: number): Promise<void> | void;
}

export interface MultiTabOpenStorageOptions {
  readonly whenBusy?: "wait" | "takeover" | "ifAvailable";
  readonly epochOwner?: "exclusive" | "attach";
  readonly expectedEpoch?: number;
  readonly verifyStealTarget?: (snapshot: LockManagerSnapshot) => boolean;
  readonly preStealSignal?: AbortSignal;
  readonly signal?: AbortSignal;
  readonly onWaiting?: () => void;
  readonly onOwnershipLost?: () => void;
  readonly onStartupStage?: RuntimeStartupObserver;
}

export interface MultiTabBackendOptions {
  readonly implementation: MultiTabImplementation;
  readonly name: string;
  readonly startupRoot?: MemoryBudget;
  readonly sharedRoot?: MemoryBackendSharedRoot;
  readonly machineId?: string;
  readonly onStartupStage?: RuntimeStartupObserver;
  readonly signal?: AbortSignal;
  readonly onWaiting?: () => void;
  readonly onState?: (status: "waiting" | "ready") => void;
  readonly onOwnershipLost?: () => void;
  readonly onFatalError?: (error: unknown, released: boolean) => void;
  readonly timings?: Partial<MultiTabTimings>;
  readonly locks?: LockManagerLike;
  readonly createChannel?: (name: string) => BroadcastChannelLike;
  readonly openStorage?: (
    implementation: MultiTabImplementation,
    name: string,
    options: MultiTabOpenStorageOptions,
  ) => Promise<StorageBackend>;
  readonly readEpochMetadata?: (
    name: string,
    signal?: AbortSignal,
  ) => Promise<{ epoch: number; lastExclusiveEpoch: number } | undefined>;
  readonly hooks?: MultiTabTestHooks;
}

export interface HeldLock {
  readonly name: string;
  release(): Promise<void>;
}

export interface LocalHandleEntry {
  readonly localHandle: number;
  readonly fileId: bigint;
  remoteHandle?: number;
  remoteTerm?: bigint;
  remoteSessionId?: string;
  pinToken?: number;
  stale: boolean;
  unlinked: boolean;
  serviceRefs: number;
  provisional: number;
  releasedDuringRebind?: boolean;
}

export interface LocalWatchEntry {
  readonly localWatchId: number;
  readonly localOwner: number;
  readonly fileId: bigint;
  readonly recursive: boolean;
  hostTerm: bigint;
  hostWatchId?: number;
  interrupted?: true;
  closed: boolean;
}

export function watchOverflow(interrupted?: true): WatchBatch {
  return interrupted
    ? { kind: "overflow", events: [], interrupted: true }
    : { kind: "overflow", events: [] };
}

export interface PeerCreditSlot {
  readonly peerId: string;
  reservedFrames: number;
  reservedBytes: number;
  activeInFlightFrames: number;
  activeInFlightBytes: number;
  retiredInFlightFrames: number;
  retiredInFlightBytes: number;
  pendingDetach: boolean;
  deferredAttach?: {
    readonly sessionId: string;
    readonly hostTerm: bigint;
  };
}

interface StagedUpload {
  readonly uploadId: string;
  readonly totalBytes: number;
  readonly buffer: Uint8Array;
  receivedBytes: number;
}

interface StagedDownload {
  readonly downloadId: string;
  readonly bytes: Uint8Array;
  readonly reservedBytes: number;
  readonly watchAckId?: number;
}

export interface HostPeerSession {
  readonly peerId: string;
  readonly sessionId: string;
  readonly hostTerm: bigint;
  readonly ownerId: number;
  readonly channel: BroadcastChannelLike;
  readonly pins: Map<number, number>;
  readonly activeReqs: Set<number>;
  readonly uploads: Map<string, StagedUpload>;
  readonly downloads: Map<string, StagedDownload>;
  readonly heldWatches: Map<number, { held: HeldWatchBatch; hostWatchId: number }>;
  readonly watchIds: Set<number>;
  readonly pendingSettledUnpins: number[];
  readonly pendingSettledWatchAcks: number[];
  readonly pendingSettledWatchCloses: number[];
  readonly pendingSettledUploadAborts: string[];
  settledFlushTimer?: ReturnType<typeof setTimeout>;
  latestWakeSeq: number;
  wakeInFlightSeq?: number;
  wakeDirty: boolean;
  lastActivityAt: number;
  peerAliveAbort: AbortController;
  revoked: boolean;
}

export class RetryOnHostReadyError extends Error {
  constructor() {
    super("retry");
  }
}
export class FailoverReplayError extends Error {
  constructor() {
    super("failover-replay");
  }
}

export interface PendingRpc {
  readonly reqId: number;
  readonly op: string;
  /** Original local arguments (with local handles) for safe replay after rebind. */
  readonly localArgs: unknown[];
  readonly data?: Uint8Array;
  readonly payloadBytes: number;
  readonly responseCookieTag?: bigint;
  readonly sent: boolean;
  sentBeforePingId?: number;
  readonly isWatchRead?: boolean;
  readonly localWatchId?: number;
  readonly replayOnSessionBreak?: boolean;
  readonly resolve: (value: any) => void;
  readonly reject: (error: unknown) => void;
}

export interface QueuedPeerOp {
  readonly op: string;
  readonly args: unknown[];
  readonly data?: Uint8Array;
  readonly responseCookieTag?: bigint;
  readonly isWatchRead?: boolean;
  readonly localWatchId?: number;
  readonly replayOnSessionBreak?: boolean;
  readonly cancelled?: () => boolean;
  readonly resolve: (value: any) => void;
  readonly reject: (error: unknown) => void;
}

export type SettlementItem =
  | { readonly kind: "unpin"; readonly pinToken: number }
  | { readonly kind: "watch-ack"; readonly ackId: number; readonly accepted: boolean }
  | { readonly kind: "watch-close"; readonly hostWatchId: number }
  | { readonly kind: "chunk-abort"; readonly uploadId: string };

export function abortError(): FilesystemError {
  return new FilesystemError(11, "operation cancelled");
}

export function isAbortLike(error: unknown): boolean {
  if (error instanceof FilesystemError && error.errno === 11) return true;
  if (error && typeof error === "object" && Reflect.get(error, "name") === "AbortError")
    return true;
  return false;
}

export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function waitForAbortOrCancel(
  signal: AbortSignal,
  cancelled?: () => boolean,
): { promise: Promise<void>; cleanup: () => void } {
  let onAbort: (() => void) | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  const promise = new Promise<void>((resolve) => {
    onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
    if (!cancelled) return;
    poll = setInterval(() => {
      if (cancelled()) resolve();
    }, 20);
  });
  const cleanup = () => {
    if (poll) clearInterval(poll);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  };
  return { promise, cleanup };
}

/** Ends one local Host attempt whose only problem is a lapsed lease; the caller renews and retries. */
class LeaseLapsedError extends Error {}
export const LEASE_LAPSED = new LeaseLapsedError("host lease lapsed");
/** How long one call may spend renewing a lapsed lease, in lease durations from its first lapse. */
export const LEASE_RENEWAL_BUDGET_LEASES = 4;
/** One call's renewal deadline, set at its first lapse and shared by every retry of that call. */
export interface LeaseRenewalBudget {
  deadline?: number;
}

export async function raceWithAbort(
  promise: Promise<unknown>,
  signal: AbortSignal,
  cancelled?: () => boolean,
): Promise<void> {
  if (signal.aborted || cancelled?.()) return;
  const waiter = waitForAbortOrCancel(signal, cancelled);
  try {
    await Promise.race([promise.catch(() => {}), waiter.promise]);
  } finally {
    waiter.cleanup();
  }
}

export async function awaitUnlessCancelled<T>(
  promise: Promise<T>,
  cancelled?: () => boolean,
): Promise<T> {
  if (!cancelled) return promise;
  if (cancelled()) {
    void promise.catch(() => {});
    throw abortError();
  }
  let poll: ReturnType<typeof setInterval> | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      promise.then(resolve, reject);
      poll = setInterval(() => {
        if (cancelled()) reject(abortError());
      }, 20);
    });
  } finally {
    if (poll) clearInterval(poll);
  }
}

export function linkAbortSignals(...signals: (AbortSignal | undefined)[]): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const listeners: [AbortSignal, () => void][] = [];
  const abort = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  for (const sig of signals) {
    if (!sig) continue;
    if (sig.aborted) {
      controller.abort();
      break;
    }
    sig.addEventListener("abort", abort, { once: true });
    listeners.push([sig, abort]);
  }
  return {
    signal: controller.signal,
    cleanup() {
      for (const [sig, fn] of listeners) sig.removeEventListener("abort", fn);
    },
  };
}

export function acquireHeldLock(
  locks: LockManagerLike,
  name: string,
  options: LockOptions,
): Promise<HeldLock | undefined> {
  return new Promise<HeldLock | undefined>((resolve, reject) => {
    let settled = false;
    const done = locks.request(name, options, (lock) => {
      if (!lock) {
        if (!settled) {
          settled = true;
          resolve(undefined);
        }
        return;
      }
      const gate = Promise.withResolvers<void>();
      const held: HeldLock = {
        name,
        release() {
          gate.resolve();
          return done.then(
            () => {},
            () => {},
          );
        },
      };
      if (!settled) {
        settled = true;
        resolve(held);
      }
      return gate.promise;
    });
    void done.catch((error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
  });
}

export function watchLockRelease(
  locks: LockManagerLike,
  name: string,
  signal: AbortSignal,
  onReleased: () => void,
): void {
  if (signal.aborted) return;
  void locks
    .request(name, { mode: "shared", signal }, () => {
      if (!signal.aborted) onReleased();
    })
    .catch(() => {});
}

export function hasAttachClaim(
  snapshot: LockManagerSnapshot,
  scope: string,
  clientId: string | undefined,
): LockInfo | undefined {
  if (!clientId) return undefined;
  const prefix = attachClaimPrefix(scope);
  return snapshot.held?.find(
    (l) => typeof l.name === "string" && l.name.startsWith(prefix) && l.clientId === clientId,
  );
}

export function isHeldWatchBatch(value: unknown): value is HeldWatchBatch {
  return (
    typeof value === "object" &&
    value !== null &&
    "batch" in value &&
    "release" in value &&
    "rollback" in value
  );
}

export function defaultOpenStorage(
  implementation: MultiTabImplementation,
  name: string,
  options: MultiTabOpenStorageOptions,
): Promise<StorageBackend> {
  if (implementation === "opfs-memory") {
    return OpfsStorage.open(name, {
      signal: options.signal,
      onWaiting: options.onWaiting,
      onStartupStage: options.onStartupStage,
    });
  }
  return IndexedDBStorage.open(name, {
    whenBusy: options.whenBusy,
    epochOwner: options.epochOwner,
    expectedEpoch: options.expectedEpoch,
    verifyStealTarget: options.verifyStealTarget,
    preStealSignal: options.preStealSignal,
    signal: options.signal,
    onWaiting: options.onWaiting,
    onOwnershipLost: options.onOwnershipLost,
    onStartupStage: options.onStartupStage,
  });
}

/** Orders flush/sync barriers behind prior in-flight mutations and holds later mutations until
 * an active barrier settles, while allowing concurrent non-barrier mutations between barriers. */
export class BarrierGate {
  private readonly mutations = new Set<Promise<void>>();
  private activeBarrier: Promise<void> | undefined;

  runMutation<T>(fn: () => Promise<T>): Promise<T> {
    const barrier = this.activeBarrier;
    const result = barrier ? barrier.then(fn) : fn();
    const settled = result.then(
      () => {},
      () => {},
    );
    this.mutations.add(settled);
    void settled.finally(() => {
      this.mutations.delete(settled);
    });
    return result;
  }

  runBarrier<T>(fn: () => Promise<T>): Promise<T> {
    const prior = Array.from(this.mutations);
    if (this.activeBarrier) prior.push(this.activeBarrier);
    const result = prior.length ? Promise.allSettled(prior).then(fn) : fn();
    const settled = result.then(
      () => {},
      () => {},
    );
    this.activeBarrier = settled;
    void settled.finally(() => {
      if (this.activeBarrier === settled) this.activeBarrier = undefined;
    });
    return result;
  }
}
