import { Errno, isVfsErrnoError, VfsErrnoError, type ErrnoCode } from "../errno.js"
import type {
  FsContext,
  FsContextTable,
  StageContextRequest,
  StageContextResult,
} from "./process-table.js"

export interface PendingStage {
  readonly pending: true
  readonly childContextKey: bigint
}

export interface StageContinuation {
  readonly cancel: AbortController
  readonly task: Promise<StageContextResult>
  readonly parent: FsContext
}

/** A failed stage can be gone by collection time. Only the attachment keeps its errno. */
interface Completion {
  ready: boolean
  errno?: ErrnoCode
}

/** One authority attachment. The record owns the suspended operation and its successful result. */
export class StageCompletions {
  private readonly entries = new Map<bigint, Completion>()
  private closed = false

  constructor(
    private readonly table: FsContextTable,
    private readonly wake: () => void,
  ) {}

  start(req: StageContextRequest): Promise<StageContextResult | PendingStage> {
    const ack = Promise.withResolvers<StageContextResult | PendingStage>()
    // Only a resolved FIFO hands the rest of the action loop to the record. Ordinary opens
    // finish in this turn. No FIFO allocation or reservation precedes the handoff.
    const task: Promise<StageContextResult> = this.table.stageContext(req, (child, parent) => {
      if (this.closed || !child.alive || !parent.alive) throw stageGone()
      const cancel = new AbortController()
      child.continuation = { cancel, task, parent }
      const key = child.contextKey
      const entry: Completion = { ready: false }
      this.entries.set(key, entry)
      const unsubscribe = this.table.onContextRelease((released) => {
        if (released === parent.contextKey) cancel.abort()
      })
      void task.then(
        () => {
          unsubscribe()
          this.complete(key, entry)
        },
        (error: unknown) => {
          unsubscribe()
          entry.errno = isVfsErrnoError(error) ? error.errno : Errno.EIO
          // The action task has settled, so release can join it. The tombstone keeps any
          // cleanup error for keyed rollback, independently of the original action error.
          const released = () => this.complete(key, entry)
          void this.table.retireContextByKey(key).then(released, released)
        },
      )
      ack.resolve({ pending: true, childContextKey: key })
      return cancel.signal
    })
    void task.then(ack.resolve, ack.reject)
    return ack.promise
  }

  private complete(key: bigint, entry: Completion): void {
    if (this.entries.get(key) !== entry) return
    entry.ready = true
    this.wake()
  }

  *ready(): Iterable<bigint> {
    for (const [key, entry] of this.entries) {
      if (entry.ready) yield key
    }
  }

  collect(key: bigint): Promise<StageContextResult> {
    const entry = this.entries.get(key)
    if (!entry?.ready) throw stageGone()
    this.entries.delete(key)
    if (entry.errno !== undefined) throw new VfsErrnoError(entry.errno)
    const child = this.table.getByContextKey(key)
    if (!child?.continuation?.parent.alive) throw stageGone()
    const { task } = child.continuation
    child.continuation = undefined
    return task
  }

  /** Admission is sealed and no in-flight request can leave a new continuation behind. */
  async interruptPending(): Promise<void> {
    const releases: Promise<void>[] = []
    for (const [key, entry] of this.entries) {
      if (!entry.ready) releases.push(this.table.retireContextByKey(key))
    }
    // The saved action errno and any cleanup failure still belong to collection and rollback.
    await Promise.allSettled(releases)
  }

  cancel(key: bigint): void {
    this.entries.delete(key)
  }

  close(): void {
    this.closed = true
    this.entries.clear()
  }
}

function stageGone(): VfsErrnoError {
  return new VfsErrnoError(Errno.ESRCH, "Spawn stage is unavailable")
}
