import { EXEC_COMPLETION_BYTES, publishExecCompletion } from "../../proc/exec.js";
import { isSharedArrayBuffer } from "../../proc/intrinsics/host.js";
import { readOutcome } from "../../proc/outcome.js";
import { OWNER_MAX_REQUEST_ID } from "../../proc/owner/lane.js";
import type {
  CommandPrograms,
  ExecutableRegistry,
  ResolvedExecutable,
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
import { filesystemIdentity } from "./descriptor-transport.js";

export type ForkExecResolveMessage = Extract<
  WorkerProcessMessage,
  { operation: "fork-exec-resolve" }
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
  readonly transport: WorkerProcessTransport;
  readonly completion: SharedArrayBuffer;
  retired: boolean;
}

export interface ForkPrecommitResolveContext {
  readonly registry: ExecutableRegistry;
  readonly executableName: string;
  readonly commandPrograms?: CommandPrograms;
  readonly assertCoherent?: () => void;
  readonly active: () => boolean;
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
    if (entry.name === "memory" && entry.kind === "memory") hasMemory = true;
  }
  if (!hasStart) throw new ExecutableFormatError(`${name} does not export a callable _start`);
  if (!hasMemory) throw new ExecutableFormatError(`${name} does not export a linear memory`);
}

function resolveErrno(error: unknown): number {
  if (error instanceof ProcessError) return error.errno;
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
 * Keeps at most one pending lookup and one single-use prepared target per source image key.
 * Stopped-image revocation wakes the waiter immediately without cancelling shared registry
 * loaders, and discards any late settlement.
 */
export class ForkPrecommitCache {
  private readonly prepared = new Map<number, PreparedForkTarget>();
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
    this.prepared.delete(sourceImage);
    const lookup: PendingForkResolve = {
      sourceImage,
      senderPid: sender.pid,
      transport: sender,
      completion: message.completion,
      retired: false,
    };
    this.pending.set(sourceImage, lookup);
    this.pendingByPid.set(sender.pid, lookup);
    const assertLive = () => {
      if (lookup.retired || !context.active())
        throw new ProcessError(ProcessErrno.SRCH, "fork exec sender stopped");
      context.assertCoherent?.();
    };
    try {
      assertLive();
      const resolved = await context.registry.resolve(
        context.executableName,
        message.cwd,
        assertLive,
        message.argv,
        context.commandPrograms,
        undefined,
        undefined,
        { refuseHosted: true },
      );
      if (lookup.retired) return;
      assertLive();
      if (resolved.kind !== "module")
        throw new ExecutableFormatError(`${context.executableName} is not a Wasm module`);
      validateForkExecModule(resolved.module, context.executableName);
      this.clearPending(lookup);
      this.prepared.set(sourceImage, {
        sourceImage,
        senderPid: sender.pid,
        requestId: message.requestId,
        reservationPid: message.reservationPid,
        executable: resolved,
      });
      publishAndWake(sender, message.completion, 0);
    } catch (error) {
      if (lookup.retired) return;
      this.clearPending(lookup);
      publishAndWake(sender, message.completion, -resolveErrno(error), error);
    }
  }

  /** Single-use consume for an admitted `FORK_EXEC` launch matching `(sourceImage, requestId, pid)`. */
  consume(
    sourceImage: number,
    requestId: number,
    reservationPid: number,
  ): ResolvedExecutable | undefined {
    const cached = this.prepared.get(sourceImage);
    if (!cached) return undefined;
    if (cached.requestId === requestId && cached.reservationPid === reservationPid) {
      this.prepared.delete(sourceImage);
      return cached.executable;
    }
    if (requestId >= cached.requestId || cached.reservationPid !== reservationPid) {
      this.prepared.delete(sourceImage);
    }
    return undefined;
  }

  /** Evict stale cached targets when the owner rejects or advances past `requestId`. */
  evictOnRequest(sourceImage: number, requestId: number): void {
    const cached = this.prepared.get(sourceImage);
    if (cached && requestId >= cached.requestId) this.prepared.delete(sourceImage);
  }

  /** Evict cached targets and retire any pending lookup for an image (on stop, preset exit, retire). */
  evictImage(sourceImage: number | undefined, senderPid?: number): void {
    if (sourceImage !== undefined) this.prepared.delete(sourceImage);
    this.retirePending(sourceImage, senderPid);
    if (senderPid !== undefined && sourceImage === undefined) {
      for (const [key, target] of this.prepared) {
        if (target.senderPid === senderPid) this.prepared.delete(key);
      }
    }
  }

  dispose(): void {
    for (const lookup of Array.from(this.pending.values())) this.failLookup(lookup);
    this.pending.clear();
    this.pendingByPid.clear();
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
    await this.handleResolve(message, sender, host.sourceImage, {
      registry: host.registry,
      executableName: host.executableName(senderPid, message.executable),
      commandPrograms: host.commandPrograms(rootPid),
      assertCoherent: host.assertCoherent,
      active: () => {
        if (host.suspended() || isRevoked(filesystemIdentity(sender))) return false;
        try {
          return readOutcome(workerProcessState(sender).signals.outcome) === null;
        } catch {
          return false;
        }
      },
    });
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

  private retirePending(sourceImage: number | undefined, senderPid: number | undefined): void {
    const byImage = sourceImage === undefined ? undefined : this.pending.get(sourceImage);
    const byPid = senderPid === undefined ? undefined : this.pendingByPid.get(senderPid);
    if (byImage) this.failLookup(byImage);
    if (byPid && byPid !== byImage) this.failLookup(byPid);
  }

  private failLookup(lookup: PendingForkResolve): void {
    if (lookup.retired) return;
    lookup.retired = true;
    this.clearPending(lookup);
    const error = new ProcessError(ProcessErrno.SRCH, "fork exec sender stopped");
    publishAndWake(lookup.transport, lookup.completion, -ProcessErrno.SRCH, error);
  }
}
