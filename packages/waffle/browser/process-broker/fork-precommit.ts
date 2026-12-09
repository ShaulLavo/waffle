import { WASM_MEMORY_NAME, WasmJsKind } from "../../memory/wasm-format.js";
import { FilesystemError } from "../../core/filesystem.js";
import { EXEC_COMPLETION_BYTES, publishExecCompletion } from "../../proc/exec.js";
import { isSharedArrayBuffer } from "../../proc/intrinsics/host.js";
import { readOutcome } from "../../proc/outcome.js";
import { OWNER_MAX_REQUEST_ID } from "../../proc/owner/lane.js";
import {
  ExecutableLeaseHolder,
  type CommandPrograms,
  type ExecutableRegistry,
  type ResolvedExecutable,
} from "../../proc/registry.js";
import {
  ExecutableFormatError,
  startFailure,
  startFailureErrno,
} from "../../proc/start-failure.js";
import { ProcessErrno, ProcessError, type ProcessExit } from "../../proc/types.js";
import {
  wakeWorkerProcess,
  workerProcessDirectoryId,
  workerProcessState,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js";
import { isVfsIdentityRevoked as isRevoked } from "../../vfs/runtime-bridge.js";
import type { ExecutableCwdContext } from "../../vfs/types.js";
import { filesystemIdentity } from "./descriptor-transport.js";
import { ProcOperation } from "../../proc/owner/proc-operation.js";

export type ForkExecResolveMessage = Extract<
  WorkerProcessMessage,
  { operation: typeof ProcOperation.FORK_EXEC_RESOLVE }
>;

interface PreparedForkTarget {
  readonly sourceImage: number;
  readonly senderPid: number;
  readonly requestId: number;
  readonly reservationPid: number;
  readonly executable: ResolvedExecutable;
}

interface PendingForkResolve {
  readonly sourceImage: number;
  readonly senderPid: number;
  readonly abort: AbortController;
  transport: WorkerProcessTransport | undefined;
  completion: SharedArrayBuffer | undefined;
  detach: (() => void) | undefined;
  retired: boolean;
}

export interface ForkPrecommitResolveContext {
  readonly registry: ExecutableRegistry;
  readonly executableName: string;
  readonly commandPrograms?: CommandPrograms;
  readonly cwdContext?: ExecutableCwdContext;
  readonly assertCoherent?: () => void;
  readonly active: () => boolean;
}

function preparedKey(requestId: number, reservationPid: number): string {
  return `${requestId}:${reservationPid}`;
}

/**
 * Static Wasm format check for Phase 1 `FORK_EXEC`: verifies callable `_start` and exported
 * `memory` before the owner commits a visible directory row.
 */
export function validateForkExecModule(module: WebAssembly.Module, name: string): void {
  let hasStart = false;
  let hasMemory = false;
  for (const entry of WebAssembly.Module.exports(module)) {
    if (entry.name === "_start" && entry.kind === "function") hasStart = true;
    if (entry.name === WASM_MEMORY_NAME && entry.kind === WasmJsKind.Memory) hasMemory = true;
  }
  if (!hasStart) throw new ExecutableFormatError(`${name} does not export a callable _start`);
  if (!hasMemory) throw new ExecutableFormatError(`${name} does not export a linear memory`);
}

function resolveErrno(error: unknown): number {
  if (error instanceof ProcessError || error instanceof FilesystemError) return error.errno;
  return startFailureErrno(startFailure(error).error);
}

function publishAndWake(
  transport: WorkerProcessTransport,
  completion: SharedArrayBuffer,
  result: number,
  error?: unknown,
): void {
  if (isSharedArrayBuffer(completion) && completion.byteLength === EXEC_COMPLETION_BYTES) {
    publishExecCompletion(completion, result, error);
  }
  wakeWorkerProcess(transport);
}

export function rejectForkExecResolve(
  message: ForkExecResolveMessage,
  error: unknown = new ProcessError(ProcessErrno.SRCH, "fork exec sender is unavailable"),
): void {
  publishAndWake(message.transport, message.completion, -resolveErrno(error), error);
}

/**
 * Page-owned precommit `FORK_EXEC` target resolver and single-use prepared-target cache.
 *
 * Keeps prepared targets keyed by exact `(sourceImage, requestId, reservationPid)` independently
 * of pending lookups. Eviction follows exact owner dispositions (`launch`, `refused`,
 * `preset-outcome`, `fork-disposed`, `image-settled`), never the next guest message or the start
 * of parent retirement. Stopped-image revocation wakes the waiter and detaches all per-image
 * references immediately without cancelling shared registry loaders.
 */
export class ForkPrecommitCache {
  private readonly prepared = new Map<number, Map<string, PreparedForkTarget>>();
  private readonly pending = new Map<number, PendingForkResolve>();
  private readonly pendingByPid = new Map<number, PendingForkResolve>();

  async handleResolve(
    message: ForkExecResolveMessage,
    sender: WorkerProcessTransport,
    sourceImage: number,
    context: ForkPrecommitResolveContext,
  ): Promise<void> {
    if (!this.validMessage(message)) {
      const error = new ProcessError(ProcessErrno.INVAL, "invalid fork-exec precommit request");
      publishAndWake(sender, message.completion, -ProcessErrno.INVAL, error);
      return;
    }
    this.retirePending(sourceImage, sender.pid);
    this.evictOlderForReservation(sourceImage, message.reservationPid, message.requestId);
    const live: { active?: () => boolean; assertCoherent?: () => void } = {
      active: context.active,
      assertCoherent: context.assertCoherent,
    };
    const abort = new AbortController();
    const lookup: PendingForkResolve = {
      sourceImage,
      senderPid: sender.pid,
      abort,
      transport: sender,
      completion: message.completion,
      detach: () => {
        live.active = undefined;
        live.assertCoherent = undefined;
      },
      retired: false,
    };
    this.pending.set(sourceImage, lookup);
    this.pendingByPid.set(sender.pid, lookup);
    const assertLive = () => {
      if (lookup.retired || !live.active?.())
        throw new ProcessError(ProcessErrno.SRCH, "fork exec sender stopped");
      live.assertCoherent?.();
    };
    try {
      assertLive();
      const resolved = await context.registry.resolve(
        context.executableName,
        context.cwdContext ? null : message.cwd,
        assertLive,
        message.argv,
        context.commandPrograms,
        undefined,
        context.cwdContext,
        { refuseHosted: true, signal: abort.signal },
      );
      const leaseHolder = new ExecutableLeaseHolder(resolved.lease);
      try {
        if (lookup.retired) return;
        assertLive();
        if (resolved.kind !== "module")
          throw new ExecutableFormatError(`${context.executableName} is not a Wasm module`);
        validateForkExecModule(resolved.module, context.executableName);
        this.finishPending(lookup);
        const ownedLease = leaseHolder.take();
        this.storePrepared({
          sourceImage,
          senderPid: sender.pid,
          requestId: message.requestId,
          reservationPid: message.reservationPid,
          executable: ownedLease ? { ...resolved, lease: ownedLease } : resolved,
        });
      } finally {
        leaseHolder.release();
      }
      publishAndWake(sender, message.completion, 0);
    } catch (error) {
      if (lookup.retired) return;
      this.finishPending(lookup);
      publishAndWake(sender, message.completion, -resolveErrno(error), error);
    }
  }

  /** Single-use consume for an admitted `FORK_EXEC` launch matching `(sourceImage, requestId, pid)`. */
  consume(
    sourceImage: number,
    requestId: number,
    reservationPid: number,
  ): ResolvedExecutable | undefined {
    const bucket = this.prepared.get(sourceImage);
    if (!bucket) return undefined;
    const key = preparedKey(requestId, reservationPid);
    const cached = bucket.get(key);
    if (!cached) return undefined;
    bucket.delete(key);
    this.evictReservationEntries(sourceImage, bucket, reservationPid, requestId);
    return cached.executable;
  }

  /** Evict cached targets for the exact refused `(sourceImage, requestId, *)`. */
  evictOnRequest(sourceImage: number, requestId: number): void {
    const bucket = this.prepared.get(sourceImage);
    if (!bucket) return;
    for (const [key, target] of Array.from(bucket.entries())) {
      if (target.requestId !== requestId) continue;
      bucket.delete(key);
      target.executable.lease?.release();
    }
    if (bucket.size === 0) this.prepared.delete(sourceImage);
  }

  /** Evict cached targets for a disposed reservation `(sourceImage, *, reservationPid)`. */
  evictReservation(sourceImage: number, reservationPid: number): void {
    const bucket = this.prepared.get(sourceImage);
    if (!bucket) return;
    this.evictReservationEntries(sourceImage, bucket, reservationPid);
  }

  /**
   * Cancel any in-flight precommit lookup for an image (on parent stop or retirement start)
   * WITHOUT evicting committed prepared targets that still await their ordered owner launch notice.
   */
  retirePending(sourceImage: number | undefined, senderPid?: number): void {
    const byImage = sourceImage === undefined ? undefined : this.pending.get(sourceImage);
    const byPid = senderPid === undefined ? undefined : this.pendingByPid.get(senderPid);
    if (byImage) this.failLookup(byImage);
    if (byPid && byPid !== byImage) this.failLookup(byPid);
  }

  /** Evict all remaining cached targets and retire pending lookups on `image-settled`. */
  evictImage(sourceImage: number | undefined, senderPid?: number): void {
    if (sourceImage !== undefined) {
      const bucket = this.prepared.get(sourceImage);
      this.prepared.delete(sourceImage);
      if (bucket) {
        for (const target of bucket.values()) target.executable.lease?.release();
      }
    }
    this.retirePending(sourceImage, senderPid);
    if (senderPid !== undefined && sourceImage === undefined) {
      this.evictPreparedBySenderPid(senderPid);
    }
  }

  private evictPreparedBySenderPid(senderPid: number): void {
    for (const [imageKey, bucket] of Array.from(this.prepared.entries())) {
      this.evictBucketBySenderPid(bucket, senderPid);
      if (bucket.size === 0) this.prepared.delete(imageKey);
    }
  }

  private evictBucketBySenderPid(bucket: Map<string, PreparedForkTarget>, senderPid: number): void {
    for (const [entryKey, target] of Array.from(bucket.entries())) {
      if (target.senderPid !== senderPid) continue;
      bucket.delete(entryKey);
      target.executable.lease?.release();
    }
  }

  dispose(): void {
    for (const lookup of Array.from(this.pending.values())) this.failLookup(lookup);
    this.pending.clear();
    this.pendingByPid.clear();
    for (const bucket of this.prepared.values()) {
      for (const target of bucket.values()) target.executable.lease?.release();
    }
    this.prepared.clear();
  }

  /** Validate sender identity and dispatch a page-side precommit `FORK_EXEC` resolve request. */
  async dispatchMessage(
    message: ForkExecResolveMessage,
    senderPid: number,
    sender: WorkerProcessTransport | undefined,
    result: ProcessExit | null,
    host: {
      readonly sourceImage: number | undefined;
      readonly registry: ExecutableRegistry;
      readonly executableName: (pid: number, name: string) => string;
      readonly commandPrograms: (rootPid: number) => CommandPrograms | undefined;
      readonly assertCoherent?: () => void;
      readonly suspended: () => boolean;
    },
  ): Promise<void> {
    if (
      !sender ||
      result ||
      host.sourceImage === undefined ||
      workerProcessState(message.transport).pid !== senderPid ||
      workerProcessDirectoryId(sender) !== workerProcessDirectoryId(message.transport)
    ) {
      rejectForkExecResolve(message);
      return;
    }
    const rootPid = workerProcessState(sender).rootPid;
    const fsIdentity = filesystemIdentity(sender);
    await this.handleResolve(message, sender, host.sourceImage, {
      registry: host.registry,
      executableName: host.executableName(senderPid, message.executable),
      commandPrograms: sender.hostPrograms ?? host.commandPrograms(rootPid),
      cwdContext: { forkParentPid: fsIdentity.pid, childTaskPid: message.reservationPid },
      assertCoherent: host.assertCoherent,
      active: () => {
        if (host.suspended() || isRevoked(fsIdentity)) return false;
        try {
          return readOutcome(workerProcessState(sender).signals.outcome) === null;
        } catch {
          return false;
        }
      },
    });
  }

  private storePrepared(target: PreparedForkTarget): void {
    let bucket = this.prepared.get(target.sourceImage);
    if (!bucket) {
      bucket = new Map();
      this.prepared.set(target.sourceImage, bucket);
    }
    const key = preparedKey(target.requestId, target.reservationPid);
    const previous = bucket.get(key);
    bucket.set(key, target);
    if (previous && previous.executable.lease !== target.executable.lease) {
      previous.executable.lease?.release();
    }
  }

  private evictOlderForReservation(
    sourceImage: number,
    reservationPid: number,
    currentRequestId: number,
  ): void {
    const bucket = this.prepared.get(sourceImage);
    if (!bucket) return;
    for (const [key, target] of Array.from(bucket.entries())) {
      if (target.reservationPid === reservationPid && target.requestId < currentRequestId) {
        bucket.delete(key);
        target.executable.lease?.release();
      }
    }
    if (bucket.size === 0) this.prepared.delete(sourceImage);
  }

  private evictReservationEntries(
    sourceImage: number,
    bucket: Map<string, PreparedForkTarget>,
    reservationPid: number,
    maxRequestId?: number,
  ): void {
    for (const [key, target] of Array.from(bucket.entries())) {
      if (target.reservationPid !== reservationPid) continue;
      if (maxRequestId !== undefined && target.requestId > maxRequestId) continue;
      bucket.delete(key);
      target.executable.lease?.release();
    }
    if (bucket.size === 0) this.prepared.delete(sourceImage);
  }

  private validMessage(message: ForkExecResolveMessage): boolean {
    return (
      Number.isInteger(message.requestId) &&
      message.requestId >= 1 &&
      message.requestId < OWNER_MAX_REQUEST_ID &&
      Number.isInteger(message.reservationPid) &&
      message.reservationPid >= 1 &&
      typeof message.executable === "string" &&
      typeof message.cwd === "string" &&
      Array.isArray(message.argv) &&
      isSharedArrayBuffer(message.completion) &&
      message.completion.byteLength === EXEC_COMPLETION_BYTES
    );
  }

  private clearPending(lookup: PendingForkResolve): void {
    if (this.pending.get(lookup.sourceImage) === lookup) this.pending.delete(lookup.sourceImage);
    if (this.pendingByPid.get(lookup.senderPid) === lookup)
      this.pendingByPid.delete(lookup.senderPid);
  }

  private finishPending(lookup: PendingForkResolve): void {
    this.clearPending(lookup);
    lookup.detach?.();
    lookup.detach = undefined;
    lookup.transport = undefined;
    lookup.completion = undefined;
  }

  private failLookup(lookup: PendingForkResolve): void {
    if (lookup.retired) return;
    lookup.retired = true;
    const transport = lookup.transport;
    const completion = lookup.completion;
    this.finishPending(lookup);
    const error = new ProcessError(ProcessErrno.SRCH, "fork exec sender stopped");
    if (transport && completion) publishAndWake(transport, completion, -ProcessErrno.SRCH, error);
    lookup.abort.abort(error);
  }
}
