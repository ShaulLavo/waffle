import { Errno, VfsErrnoError } from "../errno.js"
import { isHostError, toVfsError } from "./errors.js"
import type { HostCalls, HostHandle, PathHandle } from "./host-calls.js"
import type { HostRecord } from "./records.js"

export interface HeldLimits {
  /** Held directory handles nothing pins, kept open for reuse. */
  readonly maxUnpinnedHandles: number
  /** Every host descriptor the mount may hold at once; past it, guests get `ENFILE`. */
  readonly maxDescriptors: number
}

/** Opens `record`'s directory again from its parent, checking it is the same directory. */
export type ReopenDirectory = (record: HostRecord) => Promise<PathHandle>

function heldOf(record: HostRecord) {
  if (!record.directory) throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory")
  return record.directory
}

/**
 * The one way the driver reaches the host through a directory, and the owner of every host
 * descriptor it opens.
 *
 * `use([dir, …], fn)` counts a call in flight on each directory for as long as `fn` runs, so no
 * handle it passes is closed under it, and reopens any directory whose handle was evicted. A
 * directory a `retainOpen` pins (a cwd, a rooted handle, an open description) keeps its handle;
 * the rest stay open up to `maxUnpinnedHandles`, least recently used closed first.
 *
 * Every descriptor counts against `maxDescriptors`. Past it, idle handles close first, then the
 * open fails `ENFILE`; a host `EMFILE` closes idle handles and retries once.
 */
export class HeldDirectories {
  /**
   * Directories with an open handle that nothing pins and no call uses, oldest use first. Keyed
   * by record, not number: a dropped record and its replacement share a number.
   */
  private readonly idle = new Set<HostRecord>()
  /** Closes started and not yet finished; their descriptors still count. */
  private readonly closing = new Set<Promise<void>>()
  private openDescriptors = 0

  constructor(
    private readonly calls: HostCalls,
    private readonly limits: HeldLimits,
    private readonly reopen: ReopenDirectory,
  ) {}

  /** Host descriptors open once every close already started has finished. */
  async settledDescriptorCount(): Promise<number> {
    while (this.closing.size > 0) await Promise.all(this.closing)
    return this.openDescriptors
  }

  /** Run `fn` with the handle of every directory in `dirs`, each kept open until it settles. */
  async use<T>(
    dirs: readonly HostRecord[],
    fn: (handles: readonly PathHandle[]) => Promise<T>,
  ): Promise<T> {
    const handles: PathHandle[] = []
    const entered: HostRecord[] = []
    try {
      for (const dir of dirs) {
        handles.push(await this.enter(dir))
        entered.push(dir)
      }
      return await fn(handles)
    } finally {
      for (const dir of entered) this.leave(dir)
    }
  }

  /** Give `record` the handle a lookup opened, if it has none; returns whether it took it. */
  adopt(record: HostRecord, handle: PathHandle): boolean {
    const held = heldOf(record)
    if (held.handle || held.opening) return false
    held.handle = handle
    this.settle(record)
    return true
  }

  /** `record`'s pins changed: a pinned directory leaves the idle set, an unpinned one joins it. */
  pinChanged(record: HostRecord): void {
    if (!record.directory) return
    if (record.retains > 0) {
      this.idle.delete(record)
      return
    }
    this.settle(record)
  }

  /** Close `record`'s handle as its record is dropped. Only an idle record is dropped. */
  drop(record: HostRecord): void {
    this.idle.delete(record)
    const handle = record.directory?.handle
    if (!handle) return
    record.directory.handle = undefined
    void this.close(handle)
  }

  /** Count the mount root's handle, opened before the mount had a budget, and hold it. */
  holdRoot(root: HostRecord, handle: PathHandle): void {
    this.openDescriptors++
    heldOf(root).handle = handle
  }

  /** Open one host descriptor through `open`, counted against the budget. */
  async open<H extends HostHandle>(open: () => Promise<H>): Promise<H> {
    await this.reserve()
    try {
      return await this.openOnce(open)
    } catch (error) {
      this.openDescriptors--
      throw toVfsError(error)
    }
  }

  /**
   * Run `commit`, then open through `open` the descriptor that observes what it made. The
   * descriptor's place in the budget is taken before `commit` runs, so a change that completed
   * never fails for want of one. Opens nothing when `commit` makes nothing.
   */
  async openAfter<H extends HostHandle>(
    commit: () => Promise<boolean>,
    open: () => Promise<H>,
  ): Promise<H | undefined> {
    await this.reserve()
    try {
      if (!(await commit())) {
        this.openDescriptors--
        return undefined
      }
      return await this.openOnce(open)
    } catch (error) {
      this.openDescriptors--
      throw toVfsError(error)
    }
  }

  /** Run `fn`, which opens and closes one descriptor of its own, counted against the budget. */
  async transient<T>(fn: () => Promise<T>): Promise<T> {
    await this.reserve()
    try {
      return await this.openOnce(fn)
    } catch (error) {
      throw toVfsError(error)
    } finally {
      this.openDescriptors--
    }
  }

  /** Close a descriptor `open` counted. */
  close(handle: HostHandle): Promise<void> {
    const closing = this.calls
      .close(handle)
      .catch(() => {
        // A close error leaves nothing to undo; the descriptor is gone either way.
      })
      .finally(() => {
        this.openDescriptors--
        this.closing.delete(closing)
      })
    this.closing.add(closing)
    return closing
  }

  /** Close every handle, once the mount's lifetime has seen every call finish. */
  async closeAll(records: Iterable<HostRecord>): Promise<void> {
    const closing: Promise<void>[] = []
    for (const record of records) {
      const handle = record.directory?.handle
      if (!handle) continue
      record.directory.handle = undefined
      closing.push(this.close(handle))
    }
    this.idle.clear()
    await Promise.all(closing)
    await this.settledDescriptorCount()
  }

  private async openOnce<T>(open: () => Promise<T>): Promise<T> {
    try {
      return await open()
    } catch (error) {
      if (!isHostError(error, "EMFILE") || this.idle.size === 0) throw error
      await this.evictIdle(this.idle.size)
      return open()
    }
  }

  private async reserve(): Promise<void> {
    if (this.openDescriptors >= this.limits.maxDescriptors) {
      await this.evictIdle(this.openDescriptors - this.limits.maxDescriptors + 1)
    }
    if (this.openDescriptors >= this.limits.maxDescriptors) await this.settledDescriptorCount()
    if (this.openDescriptors >= this.limits.maxDescriptors) {
      throw new VfsErrnoError(Errno.ENFILE, "The host mount's descriptor budget is used up")
    }
    this.openDescriptors++
  }

  private async enter(record: HostRecord): Promise<PathHandle> {
    const held = heldOf(record)
    held.inFlight++
    this.idle.delete(record)
    try {
      return held.handle ?? (await this.ensureOpen(record))
    } catch (error) {
      this.leave(record)
      throw error
    }
  }

  private leave(record: HostRecord): void {
    heldOf(record).inFlight--
    this.settle(record)
  }

  private ensureOpen(record: HostRecord): Promise<PathHandle> {
    const held = heldOf(record)
    if (held.opening) return held.opening
    // The reopen starts after `opening` is set, so every caller meanwhile shares this one.
    const opening = Promise.resolve()
      .then(() => this.reopen(record))
      .then((handle) => {
        held.handle = handle
        return handle
      })
      .finally(() => {
        held.opening = undefined
      })
    held.opening = opening
    return opening
  }

  /** Put a directory nothing uses or pins at the back of the idle set, then trim the set. */
  private settle(record: HostRecord): void {
    const held = heldOf(record)
    if (!held.handle || held.inFlight > 0 || record.retains > 0) return
    this.idle.delete(record)
    this.idle.add(record)
    if (this.idle.size > this.limits.maxUnpinnedHandles) {
      void this.evictIdle(this.idle.size - this.limits.maxUnpinnedHandles)
    }
  }

  private async evictIdle(count: number): Promise<void> {
    const closing: Promise<void>[] = []
    for (const record of this.idle) {
      if (closing.length >= count) break
      this.idle.delete(record)
      const handle = record.directory!.handle!
      record.directory!.handle = undefined
      closing.push(this.close(handle))
    }
    await Promise.all(closing)
  }
}
