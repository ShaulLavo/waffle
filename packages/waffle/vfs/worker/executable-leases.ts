import { Errno, VfsErrnoError } from "../errno.js"
import type { VfsEngine } from "../engine.js"
import type { RetainedDirRef } from "../engine-helpers.js"
import type {
  CallerContext,
  ExecutableCwdContext,
  VfsExecutableLease,
  VfsExecutableProbe,
} from "../types.js"
import { okResponse as ok, type HandledRequest } from "./page-replies.js"

function serializeExecutableProbe(probe: VfsExecutableProbe) {
  return {
    path: probe.path,
    ...(probe.hostMount ? { hostMount: true } : {}),
    fileIdentity: probe.fileIdentity,
    contentVersion: probe.contentVersion,
    metadataVersion: probe.metadataVersion,
    entryVersion: probe.entryVersion,
    size: Number(probe.size),
    ...(probe.verifiedDigest !== undefined ? { verifiedDigest: probe.verifiedDigest } : {}),
    ...(probe.reusable === false ? { reusable: false } : {}),
    prefix: probe.prefix,
  }
}

/**
 * Kernel-worker table of pinned VFS executable leases and unpinned executable probes.
 * Drains every active lease on kernel disposal so tmpfs/diskfs pins are never leaked.
 */
export class ExecutableLeaseTable {
  private readonly leases = new Map<number, VfsExecutableLease>()
  private nextId = 1

  constructor(
    private readonly engine: VfsEngine,
    private readonly withCwdRef: <T>(
      cwdContext: ExecutableCwdContext,
      fn: (cwd: RetainedDirRef | undefined) => Promise<T>,
    ) => Promise<T>,
    private readonly caller: CallerContext,
  ) {}

  get size(): number {
    return this.leases.size
  }

  async acquire(
    reqId: number,
    path: string,
    cwdContext?: ExecutableCwdContext,
  ): Promise<HandledRequest> {
    const lease = cwdContext
      ? await this.acquireWithCwd(path, cwdContext)
      : await this.engine.acquireExecutableLease(path, this.caller)
    if (!lease) return ok(reqId, undefined)
    const leaseId = this.nextId++
    this.leases.set(leaseId, lease)
    const payload = {
      leaseId,
      ...serializeExecutableProbe(lease),
    }
    return ok(reqId, payload, () => this.release(leaseId))
  }

  private async acquireWithCwd(
    path: string,
    cwdContext: ExecutableCwdContext,
  ): Promise<VfsExecutableLease | undefined> {
    let acquired: VfsExecutableLease | undefined
    try {
      return await this.withCwdRef(cwdContext, async (cwd) => {
        const lease = await this.engine.acquireExecutableLease(
          path,
          this.caller,
          cwd ? { cwd, allowRelative: true } : { allowRelative: true },
        )
        acquired = lease
        return lease
      })
    } catch (error) {
      if (acquired) await acquired.release().catch(() => {})
      throw error
    }
  }

  async read(reqId: number, leaseId: number, maxBytes: number): Promise<HandledRequest> {
    const lease = this.leases.get(leaseId)
    if (!lease) throw new VfsErrnoError(Errno.EBADF, `Unknown executable lease ${leaseId}`)
    const bytes = await lease.readAll(maxBytes)
    return {
      response: { id: reqId, ok: true, result: bytes },
      transfer: [bytes.buffer],
    }
  }

  async release(leaseId: number): Promise<void> {
    const lease = this.leases.get(leaseId)
    if (!lease) return
    this.leases.delete(leaseId)
    await lease.release()
  }

  async probe(
    path: string,
    cwdContext?: ExecutableCwdContext,
  ): Promise<ReturnType<typeof serializeExecutableProbe> | undefined> {
    const probe = cwdContext
      ? await this.withCwdRef(cwdContext, (cwd) =>
          this.engine.probeExecutable(
            path,
            this.caller,
            cwd ? { cwd, allowRelative: true } : { allowRelative: true },
          ),
        )
      : await this.engine.probeExecutable(path, this.caller)
    return probe ? serializeExecutableProbe(probe) : undefined
  }

  async releaseAll(attempt: (op: () => Promise<unknown>) => Promise<void>): Promise<void> {
    for (const [leaseId, lease] of Array.from(this.leases)) {
      this.leases.delete(leaseId)
      await attempt(() => lease.release())
    }
  }
}
