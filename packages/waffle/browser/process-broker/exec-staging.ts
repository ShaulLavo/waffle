import type { ExecSlot, ExecSnapshot } from "../../vfs/kernel/exec-successor.js"
import { checkedProcessCwd, ProcessErrno, ProcessError } from "../../proc/types.js"
import type { ReservedExec } from "../../proc/worker-broker.js"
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
import type { ProcessFilesystem, ReservedSuccessor } from "./contracts.js"
import { filesystemIdentity, type DescriptorTransport } from "./descriptor-transport.js"
import type { ThreadParkManager } from "./threads/park.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { slotTargets } from "../../core/fd-numbering.js"
import type { ImageRecord } from "../../vfs/kernel/image-record.js"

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
  private readonly successors = new WeakMap<WorkerProcessTransport, ReservedSuccessor>()
  private readonly ttyTransfers = new WeakMap<WorkerProcessTransport, Set<number>>()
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

  /** Acquire every fallible transfer before waiting for the final kernel snapshot. */
  async reserve(
    transport: WorkerProcessTransport,
    source: WorkerProcessTransport,
    described: readonly unknown[],
    active: () => boolean,
    image?: ImageRecord,
  ): Promise<ReservedExec> {
    if (!this.filesystem.reserveSuccessor)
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
    const targets = slotTargets(transport.bindings, keptReferences)
    const streams = transport.exactDescriptors
      ? transport.bindings.flatMap(({ fd, reference }) =>
          isKeptKernelSlot(described[reference]) ? [] : [{ fd, reference }],
        )
      : undefined
    const identity = filesystemIdentity(source)
    const park = this.parks?.allocate(transport.pid)
    const staged = await this.filesystem
      .reserveSuccessor(
        identity,
        { fds: kept, expectedIncarnations: keptIncarnations, targets, streams },
        transport.exactDescriptors ? undefined : transport.cwd,
        park?.vfsHold(),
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
    const retainedTransfers = new Set<number>()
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
          retainedTransfers.add(next.transferId)
      }
      if (!active()) throw new ProcessError(ProcessErrno.SRCH, "exec sender has exited")
    } catch (error) {
      this.release(tokens, retainedTransfers)
      this.parks?.forgetStagedLane(staged.identity.laneId)
      await staged.rollback().catch((cleanup: unknown) => {
        this.failedRollbacks.set(transport, cleanup)
      })
      throw error
    }
    if (typeof stagedCwd === "string") transport.cwd = stagedCwd
    transport.data = { ...(transport.data as object | undefined), filesystem: staged.identity }
    transport.resources = tokens
    this.successors.set(transport, staged)
    if (retainedTransfers.size) this.ttyTransfers.set(transport, retainedTransfers)
    return {
      populate: async () => {
        const snapshot = await staged.populate()
        if (!snapshot) return
        this.applySnapshot(transport, tokens, keptReferences, snapshot)
        if (snapshot.stagedCwd !== null) transport.cwd = snapshot.stagedCwd
        return snapshot.stagedCwd
      },
      ...(stagedCwd !== undefined ? { stagedCwd } : {}),
      ...(transport.exactDescriptors
        ? { cwdContext: { context: staged.identity.contextKey } }
        : {}),
    }
  }

  /** The snapshot decides membership and rights. Only stream lifetimes and cursor data
   * come from the sender. A stream closed by a sibling no longer needs its transfer. */
  private applySnapshot(
    transport: WorkerProcessTransport,
    tokens: unknown[],
    keptReferences: readonly number[],
    snapshot: ExecSnapshot,
  ): void {
    const retained = new Map<number, number>()
    const resources: unknown[] = []
    transport.bindings = snapshot.slots.map((slot) => {
      const { fd, grant, resource } = slot
      let reference = resources.length
      if (typeof resource === "number") {
        reference = retained.get(resource) ?? reference
        if (!retained.has(resource)) resources.push(tokens[resource])
        retained.set(resource, reference)
      } else {
        const prior =
          slot.described === undefined ? undefined : tokens[keptReferences[slot.described]!]
        resources.push(snapshotToken(slot, resource, prior))
      }
      return {
        fd,
        reference,
        rightsBase: grant.base,
        rightsInheriting: grant.inheriting,
        ...(grant.preopen === undefined ? {} : { preopen: grant.preopen }),
      }
    })
    this.release(
      tokens.filter((token, index) => !isKeptKernelSlot(token) && !retained.has(index)),
      this.ttyTransfers.get(transport),
    )
    transport.resources = resources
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

  async publish(transport: WorkerProcessTransport): Promise<void> {
    const successor = this.successors.get(transport)
    if (!successor) throw new ProcessError(ProcessErrno.SRCH, "exec successor is gone")
    await successor.publish()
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
  private release(tokens: readonly unknown[], transfers: Set<number> | undefined): void {
    const codec = this.descriptors.discard()
    for (const token of tokens) {
      if (isWorkerTtyDescriptorToken(token) && token.transferId !== undefined) {
        if (transfers?.delete(token.transferId)) this.tty?.releaseTransfer(token.transferId)
        continue
      }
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

function snapshotToken(
  slot: ExecSlot,
  resource: Exclude<ExecSlot["resource"], number>,
  prior: unknown,
): unknown {
  if (resource === NodeKinds.SOCKET || resource === ResourceKind.ENDPOINT)
    return { kind: resource, kernelFd: slot.fd }
  const metadata = isFilesystemKernelFdToken(prior) ? prior : undefined
  return {
    kind: "filesystem",
    resource,
    kernelFd: slot.fd,
    ...(slot.fdflags === undefined ? {} : { fdflags: slot.fdflags }),
    ...(metadata?.ofd ? { ofd: metadata.ofd } : {}),
  }
}
