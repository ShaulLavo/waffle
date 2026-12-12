import { EIO } from "../../core/control/errno.js"
import { FilesystemError } from "../../core/filesystem.js"
import type { OperationId, ReconcileResult, RootedFilesystem } from "../public/types.js"
import type { DurableWriteReceipt, WriteFileOptions } from "../runtime-bridge.js"
import {
  normalizeHostPathKey,
  type BytePath,
  type ContentVersion,
  type ExecutableCwdContext,
  type FileIdentity,
  type RootOptions,
  type SyncResult,
  type VolumeId,
} from "../types.js"
import type { VfsWorkerHostClient } from "./host-client.js"
import type {
  FileMatchResult,
  HostAcquiredExecutableLease,
  HostExecutableProbe,
  HostFileIdentityRevision,
} from "./protocol.js"
import {
  absolutePath,
  acquireExecutableLeaseOnHost,
  probeExecutableOnHost,
  readExecutableLeaseOnHost,
  releaseExecutableLeaseOnHost,
  statFileIdentityOnHost,
} from "./shared-fs-helpers.js"
import {
  matchFileContentOnHost,
  removeFileIfMatchesOnHost,
  replaceFileIfMatchesOnHost,
  writeFileDurableOnHost,
  writeFileOnHost,
} from "./write-file-options.js"

export interface MatchFileContentOptions {
  readonly ifRevisions?: readonly {
    readonly fileIdentity: FileIdentity
    readonly contentVersion?: ContentVersion
  }[]
}

export interface ConditionalFileMatchOptions {
  readonly ifContent: Uint8Array
  readonly ifIdentity?: FileIdentity
  readonly ifContentVersion?: ContentVersion
}

export function runStopListenerSafe(listener: () => void): void {
  try {
    listener()
  } catch {
    // The listener's owner reports its own failure.
  }
}

export type HostWriteObserver = (event: {
  readonly path: string
  readonly writeId: number
  readonly promise: Promise<HostFileIdentityRevision | undefined>
}) => void

export interface HostWriteQueueContext {
  readonly host: VfsWorkerHostClient
  readonly readyPromise: Promise<void>
  readonly admit: <T>(work: () => Promise<T>) => Promise<T>
  readonly isClosed: () => boolean
}

/**
 * Page-side per-path serialized host write/stat queue, trusted host-write observer,
 * executable lease tracker, and conditional program file operations.
 */
export class HostPathWriteQueue {
  private readonly queues = new Map<string, Promise<void>>()
  private readonly activeWrites = new Map<
    string,
    { readonly id: number; readonly promise: Promise<HostFileIdentityRevision | undefined> }
  >()
  private readonly activeLeaseIds = new Set<number>()
  private nextWriteId = 1
  private observer?: HostWriteObserver

  constructor(private readonly ctx: HostWriteQueueContext) {}

  get activeExecutableLeaseCount(): number {
    return this.activeLeaseIds.size
  }

  setHostWriteObserver(observer: HostWriteObserver | undefined): void {
    this.observer = observer
  }

  inFlightHostWrite(
    path: string,
  ):
    | { readonly id: number; readonly promise: Promise<HostFileIdentityRevision | undefined> }
    | undefined {
    return this.activeWrites.get(normalizeHostPathKey(path))
  }

  private enqueue<T>(normPath: string, run: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(normPath) ?? Promise.resolve()
    const next = prev.then(run, run)
    const tail = next.then(
      () => {
        if (this.queues.get(normPath) === tail) this.queues.delete(normPath)
      },
      () => {
        if (this.queues.get(normPath) === tail) this.queues.delete(normPath)
      },
    )
    this.queues.set(normPath, tail)
    return next
  }

  private recordActiveWrite(
    norm: string,
    writeId: number,
    promise: Promise<HostFileIdentityRevision | undefined>,
  ): void {
    this.activeWrites.set(norm, { id: writeId, promise })
    void promise.finally(() => {
      if (this.activeWrites.get(norm)?.id === writeId) this.activeWrites.delete(norm)
    })
    this.observer?.({ path: norm, writeId, promise })
  }

  async writeFile(
    path: string,
    content: Uint8Array | string,
    options?: WriteFileOptions,
  ): Promise<void> {
    const norm = absolutePath(path)
    const key = normalizeHostPathKey(norm)
    const writeId = this.nextWriteId++
    const full = this.ctx.admit(() =>
      this.enqueue(key, () =>
        writeFileOnHost(this.ctx.host, this.ctx.readyPromise, norm, content, options),
      ),
    )
    this.recordActiveWrite(key, writeId, extractRevision(full))
    await full
  }

  writeFileDurable(
    path: string,
    content: Uint8Array | string,
    options?: WriteFileOptions,
  ): Promise<DurableWriteReceipt> {
    const norm = absolutePath(path)
    const key = normalizeHostPathKey(norm)
    const writeId = this.nextWriteId++
    const full = this.ctx.admit(() =>
      this.enqueue(key, () =>
        writeFileDurableOnHost(this.ctx.host, this.ctx.readyPromise, norm, content, options),
      ),
    )
    this.recordActiveWrite(key, writeId, extractRevision(full))
    return full.then((res) => res.receipt)
  }

  statFileIdentity(path: string): Promise<HostFileIdentityRevision | undefined> {
    const norm = absolutePath(path)
    const key = normalizeHostPathKey(norm)
    return this.ctx.admit(() =>
      this.enqueue(key, () => statFileIdentityOnHost(this.ctx.host, this.ctx.readyPromise, norm)),
    )
  }

  writeFileExclusiveReceipt(
    path: string,
    content: Uint8Array,
    mode: number,
  ): Promise<HostFileIdentityRevision> {
    const norm = absolutePath(path)
    const key = normalizeHostPathKey(norm)
    return this.ctx.admit(() =>
      this.enqueue(key, async () => {
        const res = await writeFileOnHost(
          this.ctx.host,
          this.ctx.readyPromise,
          norm,
          content,
          { exclusive: true, mode },
          { programMarker: true },
        )
        if (res.file === undefined || res.contentVersion === undefined) {
          throw new FilesystemError(EIO, `Exclusive write returned no file revision for ${norm}`)
        }
        return { fileIdentity: res.file, contentVersion: res.contentVersion }
      }),
    )
  }

  acquireExecutableLease(
    path: string,
    cwd?: ExecutableCwdContext,
    signal?: AbortSignal,
  ): Promise<HostAcquiredExecutableLease | undefined> {
    if (signal?.aborted) return Promise.resolve(undefined)
    return this.ctx.admit(async () => {
      if (signal?.aborted) return undefined
      const acquired = await acquireExecutableLeaseOnHost(
        this.ctx.host,
        this.ctx.readyPromise,
        path,
        cwd,
      )
      if (!acquired) return undefined
      if (signal?.aborted) {
        void releaseExecutableLeaseOnHost(
          this.ctx.host,
          this.ctx.readyPromise,
          acquired.leaseId,
        ).catch(() => {})
        return undefined
      }
      this.activeLeaseIds.add(acquired.leaseId)
      return acquired
    })
  }

  readExecutableLease(leaseId: number, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
    return this.ctx.admit(() =>
      readExecutableLeaseOnHost(this.ctx.host, this.ctx.readyPromise, leaseId, maxBytes),
    )
  }

  releaseExecutableLease(leaseId: number): Promise<void> {
    if (!this.activeLeaseIds.delete(leaseId)) return Promise.resolve()
    if (this.ctx.isClosed()) return Promise.resolve()
    return this.ctx.admit(() =>
      releaseExecutableLeaseOnHost(this.ctx.host, this.ctx.readyPromise, leaseId),
    )
  }

  probeExecutable(
    path: string,
    cwd?: ExecutableCwdContext,
  ): Promise<HostExecutableProbe | undefined> {
    return this.ctx.admit(() =>
      probeExecutableOnHost(this.ctx.host, this.ctx.readyPromise, path, cwd),
    )
  }

  matchFileContent(
    path: string,
    expected: Uint8Array,
    options?: {
      readonly ifRevisions?: readonly {
        readonly fileIdentity: FileIdentity
        readonly contentVersion?: ContentVersion
      }[]
    },
  ): Promise<FileMatchResult> {
    return this.ctx.admit(() =>
      matchFileContentOnHost(
        this.ctx.host,
        this.ctx.readyPromise,
        path,
        expected,
        options?.ifRevisions,
      ),
    )
  }

  replaceFileIfMatches(
    path: string,
    bytes: Uint8Array,
    options: {
      readonly ifContent: Uint8Array
      readonly ifIdentity?: FileIdentity
      readonly ifContentVersion?: ContentVersion
    },
  ): Promise<{ readonly file: FileIdentity; readonly contentVersion: ContentVersion } | undefined> {
    return this.ctx.admit(() =>
      replaceFileIfMatchesOnHost(
        this.ctx.host,
        this.ctx.readyPromise,
        path,
        bytes,
        options.ifContent,
        options.ifIdentity,
        options.ifContentVersion,
      ),
    )
  }

  removeFileIfMatches(path: string, options: ConditionalFileMatchOptions): Promise<boolean> {
    return this.ctx.admit(() =>
      removeFileIfMatchesOnHost(
        this.ctx.host,
        this.ctx.readyPromise,
        path,
        options.ifContent,
        options.ifIdentity,
        options.ifContentVersion,
      ),
    )
  }

  flush(): Promise<void> {
    return this.ctx.admit(async () => {
      await this.ctx.readyPromise
      await this.ctx.host.sync()
    })
  }

  sync(): Promise<readonly SyncResult[]> {
    return this.ctx.admit(async () => {
      await this.ctx.readyPromise
      return this.ctx.host.sync()
    })
  }

  root(path: BytePath, options?: RootOptions): Promise<RootedFilesystem> {
    return this.ctx.admit(async () => {
      await this.ctx.readyPromise
      return this.ctx.host.root(path, options)
    })
  }

  reconcile(volume: VolumeId, operation: OperationId): Promise<ReconcileResult> {
    return this.ctx.admit(async () => {
      await this.ctx.readyPromise
      return this.ctx.host.reconcile(volume, operation)
    })
  }
}

function extractRevision(
  full: Promise<{ readonly file?: FileIdentity; readonly contentVersion?: ContentVersion }>,
): Promise<HostFileIdentityRevision | undefined> {
  return full.then(
    (res) =>
      res.file !== undefined && res.contentVersion !== undefined
        ? { fileIdentity: res.file, contentVersion: res.contentVersion }
        : undefined,
    () => undefined,
  )
}
