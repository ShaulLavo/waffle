import { checkedProcessCwd, ProcessErrno, ProcessError } from "../../proc/types.js"
import type { ExecutableCwdContext } from "../../vfs/types.js"
import {
  isEndpointKernelFdToken,
  isFilesystemKernelFdToken,
  isSocketKernelFdToken,
} from "../../proc/filesystem-codec.js"
import { ResourceKind } from "../../proc/owner/resource-kind.js"
import type { TtyTransferRecord } from "../../proc/tty/controller.js"
import type { WorkerProcessTransport } from "../../proc/worker-client.js"
import { isWorkerTtyDescriptorToken, type WorkerPipeBroker } from "../../proc/worker-pipes.js"
import { RollbackError } from "../rollback-error.js"
import type { ProcessFilesystem, StagedSuccessor } from "./contracts.js"
import { filesystemIdentity, type DescriptorTransport } from "./descriptor-transport.js"
import type { ThreadParkManager } from "./threads/park.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { slotTargets } from "../../core/fd-numbering.js"
import type { ImageRecord } from "../../vfs/kernel/image-record.js"

export interface StagedExecResult {
  readonly resources: unknown[]
  /** Retained live kernel cwd for exact exec (`string` = canonical path, `null` = unlinked). */
  readonly stagedCwd?: string | null
  /** Retained kernel process identity whose live `cwdRef` resolves relative exec paths. */
  readonly cwdContext?: ExecutableCwdContext
}

/**
 * Exec admission on the page. Before the exec commits, the successor gets its own identity and
 * attached lane, kernel clones of the kept files and directories, and its own references to
 * the kept pipe and PTY ends, so the source image can dispose its table safely. Until the
 * commit these are the only holds an exec takes, and a failed exec releases exactly these.
 */
export interface ExecTtyStaging {
  retainTransfer(source: WorkerProcessTransport, endpointId: number): Promise<TtyTransferRecord>
  releaseTransfer(transferId: number): void
}

export class ExecStaging {
  private readonly successors = new WeakMap<WorkerProcessTransport, StagedSuccessor>()
  private readonly ttyTransfers = new WeakMap<WorkerProcessTransport, number[]>()
  /** Rollbacks that failed during staging, rethrown to the exec's cleanup joins by `discard`. */
  private readonly failedRollbacks = new WeakMap<WorkerProcessTransport, unknown>()

  constructor(
    private readonly filesystem: ProcessFilesystem,
    private readonly pipes: WorkerPipeBroker,
    private readonly descriptors: Pick<DescriptorTransport, "discard">,
    private readonly tty?: ExecTtyStaging,
    private readonly parks?: Pick<
      ThreadParkManager,
      "allocate" | "stageForLane" | "forgetStagedLane"
    >,
  ) {}

  /** Returns the successor's descriptor tokens (and retained cwd for exact exec). */
  async stage(
    transport: WorkerProcessTransport,
    source: WorkerProcessTransport,
    described: readonly unknown[],
    active: () => boolean,
    image?: ImageRecord,
  ): Promise<StagedExecResult> {
    if (!this.filesystem.stageSuccessor)
      throw new ProcessError(ProcessErrno.NOTSUP, "filesystem cannot stage an exec successor")
    const kept: number[] = []
    const keptIncarnations: number[] = []
    const keptReferences: number[] = []
    for (let reference = 0; reference < described.length; reference++) {
      const token = described[reference]
      if (isKeptKernelSlot(token)) {
        kept.push(token.kernelFd)
        keptIncarnations.push(token.slotIncarnation ?? 0)
        keptReferences.push(reference)
      } else if (claimsKernelSlot(token)) {
        throw new ProcessError(ProcessErrno.INVAL, "exec kernel descriptor is malformed")
      }
    }
    const hasIncarnations = keptIncarnations.some((inc) => inc !== 0)
    const park = this.parks?.allocate(transport.pid)
    const staged = await this.filesystem
      .stageSuccessor(
        filesystemIdentity(source),
        kept,
        transport.exactDescriptors ? undefined : transport.cwd,
        hasIncarnations ? keptIncarnations : undefined,
        park?.vfsHold(),
        // Each clone lands at the successor's own number for it, so its guest fd is its slot.
        slotTargets(transport.bindings, keptReferences),
        image,
      )
      .catch((error: unknown) => {
        if (!(error instanceof RollbackError)) throw error
        this.failedRollbacks.set(transport, error.cleanup)
        throw error.refusal
      })
    if (park) this.parks?.stageForLane(staged.identity.laneId, park)
    const tokens: unknown[] = []
    let stagedCwd: string | null | undefined
    const retainedTransfers: number[] = []
    try {
      if (!active()) throw new ProcessError(ProcessErrno.SRCH, "exec sender has exited")
      if (transport.exactDescriptors && staged.stagedCwd !== undefined) {
        stagedCwd = staged.stagedCwd === null ? null : checkedProcessCwd(staged.stagedCwd)
      }
      const clones = staged.kernelFds.values()
      for (const token of described) {
        const next = await this.successorToken(token, source, clones, transport.pid)
        tokens.push(next)
        if (isWorkerTtyDescriptorToken(next) && next.transferId !== undefined)
          retainedTransfers.push(next.transferId)
      }
      if (!active()) throw new ProcessError(ProcessErrno.SRCH, "exec sender has exited")
    } catch (error) {
      this.release(tokens)
      this.parks?.forgetStagedLane(staged.identity.laneId)
      await staged.rollback().catch((cleanup: unknown) => {
        this.failedRollbacks.set(transport, cleanup)
      })
      throw error
    }
    if (typeof stagedCwd === "string") transport.cwd = stagedCwd
    transport.data = { ...(transport.data as object | undefined), filesystem: staged.identity }
    this.successors.set(transport, staged)
    if (retainedTransfers.length) this.ttyTransfers.set(transport, retainedTransfers)
    return {
      resources: tokens,
      ...(stagedCwd !== undefined ? { stagedCwd } : {}),
      ...(transport.exactDescriptors
        ? { cwdContext: { context: staged.identity.contextKey } }
        : {}),
    }
  }

  /**
   * A kept kernel fd takes the next clone, and a kernel-backed endpoint's clone carries the
   * successor's own ring reference the kernel took as it staged it. A pipe or TTY end the page
   * owns gets the successor's own hold here.
   */
  private async successorToken(
    token: unknown,
    source: WorkerProcessTransport,
    clones: ArrayIterator<number>,
    pid: number,
  ): Promise<unknown> {
    if (isFilesystemKernelFdToken(token)) {
      return {
        kind: "filesystem",
        resource: token.resource,
        kernelFd: clones.next().value,
        ...(token.fdflags !== undefined ? { fdflags: token.fdflags } : {}),
        ...(token.ofd ? { ofd: token.ofd } : {}),
      }
    }
    if (isSocketKernelFdToken(token) || isEndpointKernelFdToken(token)) {
      return { kind: token.kind, kernelFd: clones.next().value }
    }
    if (isWorkerTtyDescriptorToken(token)) {
      if (!this.tty)
        throw new ProcessError(ProcessErrno.NOTSUP, "exec cannot stage TTY descriptors")
      const transfer = await this.tty.retainTransfer(source, token.endpointId)
      return { ...token, transferId: transfer.transferId }
    }
    return this.pipes.retainSuccessor(token, pid) ?? token
  }

  publish(transport: WorkerProcessTransport): void {
    this.successors.get(transport)?.publish()
  }

  /**
   * The exec did not commit: drop the successor's kernel record and lane. Every caller joins
   * the release, so no exec outcome or retirement is reported while it is still pending.
   */
  async discard(transport: WorkerProcessTransport): Promise<void> {
    const staged = this.successors.get(transport)
    const transfers = this.ttyTransfers.get(transport)
    const failed = this.failedRollbacks.get(transport)
    this.successors.delete(transport)
    this.ttyTransfers.delete(transport)
    this.failedRollbacks.delete(transport)
    if (transfers) {
      for (const id of transfers) this.tty?.releaseTransfer(id)
    }
    if (staged) this.parks?.forgetStagedLane(staged.identity.laneId)
    if (failed !== undefined) throw failed
    await staged?.rollback()
  }

  /** Close the successor references already retained; borrowed tokens discard as no-ops. */
  private release(tokens: readonly unknown[]): void {
    const codec = this.descriptors.discard()
    for (const token of tokens) {
      try {
        codec.discard(token)
      } catch {
        // A token this page cannot discard holds nothing the successor retained.
      }
    }
  }
}

/** A description the successor keeps as a kernel slot the kernel clones for it. */
function isKeptKernelSlot(
  token: unknown,
): token is { readonly kernelFd: number; readonly slotIncarnation?: number } {
  return (
    isFilesystemKernelFdToken(token) ||
    isSocketKernelFdToken(token) ||
    isEndpointKernelFdToken(token)
  )
}

/**
 * Any description naming the filesystem, a socket or a kernel-backed endpoint must be a
 * well-formed kernel fd description.
 */
function claimsKernelSlot(token: unknown): boolean {
  if (typeof token !== "object" || token === null) return false
  const kind = Reflect.get(token, "kind")
  return kind === "filesystem" || kind === NodeKinds.SOCKET || kind === ResourceKind.ENDPOINT
}
