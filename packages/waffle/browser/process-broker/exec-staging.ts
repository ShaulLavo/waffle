import { checkedProcessCwd, ProcessErrno, ProcessError } from "../../proc/types.js";
import type { ExecutableCwdContext } from "../../vfs/types.js";
import { isFilesystemKernelFdToken, isSocketKernelFdToken } from "../../proc/filesystem-codec.js";
import type { WorkerProcessTransport } from "../../proc/worker-client.js";
import type { WorkerPipeBroker } from "../../proc/worker-pipes.js";
import { RollbackError } from "../rollback-error.js";
import type { ProcessFilesystem, StagedSuccessor } from "./contracts.js";
import { filesystemIdentity, type DescriptorTransport } from "./descriptor-transport.js";

export interface StagedExecResult {
  readonly resources: unknown[];
  /** Retained live kernel cwd for exact exec (`string` = canonical path, `null` = unlinked). */
  readonly stagedCwd?: string | null;
  /** Retained kernel process identity whose live `cwdRef` resolves relative exec paths. */
  readonly cwdContext?: ExecutableCwdContext;
}

/**
 * Exec admission on the page. Before the exec commits, the successor gets its own identity and
 * attached lane, kernel clones of the kept files and directories, and its own references to
 * the kept pipe and PTY ends, so the source image can dispose its table safely. Until the
 * commit these are the only holds an exec takes, and a failed exec releases exactly these.
 */
export class ExecStaging {
  private readonly successors = new WeakMap<WorkerProcessTransport, StagedSuccessor>();
  /** Rollbacks that failed during staging, rethrown to the exec's cleanup joins by `discard`. */
  private readonly failedRollbacks = new WeakMap<WorkerProcessTransport, unknown>();

  constructor(
    private readonly filesystem: ProcessFilesystem,
    private readonly pipes: WorkerPipeBroker,
    private readonly descriptors: Pick<DescriptorTransport, "discard">,
  ) {}

  /** Returns the successor's descriptor tokens (and retained cwd for exact exec). */
  async stage(
    transport: WorkerProcessTransport,
    source: WorkerProcessTransport,
    described: readonly unknown[],
    active: () => boolean,
  ): Promise<StagedExecResult> {
    if (!this.filesystem.stageSuccessor)
      throw new ProcessError(ProcessErrno.NOTSUP, "filesystem cannot stage an exec successor");
    const kept: number[] = [];
    const keptIncarnations: number[] = [];
    for (const token of described) {
      if (isFilesystemKernelFdToken(token) || isSocketKernelFdToken(token)) {
        kept.push(token.kernelFd);
        keptIncarnations.push(token.slotIncarnation ?? 0);
      } else if (claimsFilesystem(token) || claimsSocket(token)) {
        throw new ProcessError(ProcessErrno.INVAL, "exec kernel descriptor is malformed");
      }
    }
    const hasIncarnations = keptIncarnations.some((inc) => inc !== 0);
    const staged = await this.filesystem
      .stageSuccessor(
        filesystemIdentity(source),
        kept,
        transport.exactDescriptors ? undefined : transport.cwd,
        hasIncarnations ? keptIncarnations : undefined,
      )
      .catch((error: unknown) => {
        if (!(error instanceof RollbackError)) throw error;
        this.failedRollbacks.set(transport, error.cleanup);
        throw error.refusal;
      });
    const tokens: unknown[] = [];
    let stagedCwd: string | null | undefined;
    try {
      if (!active()) throw new ProcessError(ProcessErrno.SRCH, "exec sender has exited");
      if (transport.exactDescriptors && staged.stagedCwd !== undefined) {
        stagedCwd = staged.stagedCwd === null ? null : checkedProcessCwd(staged.stagedCwd);
      }
      const clones = staged.kernelFds.values();
      for (const token of described) tokens.push(this.successorToken(token, clones, transport.pid));
    } catch (error) {
      this.release(tokens);
      await staged.rollback().catch((cleanup: unknown) => {
        this.failedRollbacks.set(transport, cleanup);
      });
      throw error;
    }
    if (typeof stagedCwd === "string") transport.cwd = stagedCwd;
    transport.data = { ...(transport.data as object | undefined), filesystem: staged.identity };
    this.successors.set(transport, staged);
    return {
      resources: tokens,
      ...(stagedCwd !== undefined ? { stagedCwd } : {}),
      ...(transport.exactDescriptors ? { cwdContext: { pid: staged.identity.pid } } : {}),
    };
  }

  /** A kept kernel fd takes the next clone; a pipe or PTY end gets the successor's own hold. */
  private successorToken(token: unknown, clones: ArrayIterator<number>, pid: number): unknown {
    if (isFilesystemKernelFdToken(token)) {
      return {
        kind: "filesystem",
        resource: token.resource,
        kernelFd: clones.next().value,
        ...(token.fdflags !== undefined ? { fdflags: token.fdflags } : {}),
        ...(token.ofd ? { ofd: token.ofd } : {}),
      };
    }
    if (isSocketKernelFdToken(token)) {
      return { kind: "socket", kernelFd: clones.next().value };
    }
    return this.pipes.retainSuccessor(token, pid) ?? token;
  }

  publish(transport: WorkerProcessTransport): void {
    this.successors.get(transport)?.publish();
  }

  /**
   * The exec did not commit: drop the successor's kernel record and lane. Every caller joins
   * the release, so no exec outcome or retirement is reported while it is still pending.
   */
  async discard(transport: WorkerProcessTransport): Promise<void> {
    const staged = this.successors.get(transport);
    const failed = this.failedRollbacks.get(transport);
    this.successors.delete(transport);
    this.failedRollbacks.delete(transport);
    if (failed !== undefined) throw failed;
    await staged?.rollback();
  }

  /** Close the successor references already retained; borrowed tokens discard as no-ops. */
  private release(tokens: readonly unknown[]): void {
    const codec = this.descriptors.discard();
    for (const token of tokens) {
      try {
        codec.discard(token);
      } catch {
        // A token this page cannot discard holds nothing the successor retained.
      }
    }
  }
}

/** Any description naming the filesystem must be a well-formed kernel fd description. */
function claimsFilesystem(token: unknown): boolean {
  return typeof token === "object" && token !== null && Reflect.get(token, "kind") === "filesystem";
}

/** Any description naming a socket must be a well-formed socket kernel fd description. */
function claimsSocket(token: unknown): boolean {
  return typeof token === "object" && token !== null && Reflect.get(token, "kind") === "socket";
}
