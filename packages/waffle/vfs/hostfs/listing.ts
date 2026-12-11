import { compareBytes } from "../bytes.js"
import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js"
import type { DirectoryEntry, InodeId, NodeKind } from "../types.js"
import { toHostName, type HostName } from "./names.js"

/** One listing's workers; the driver-wide `HostCallLimit` caps them all together. */
const LISTING_WORKERS = 2

/**
 * A cap on host calls of one kind across the whole driver. Each call holds a libuv thread, so a
 * cap below libuv's pool of four leaves threads for other file I/O and DNS however many
 * listings run at once.
 */
export class HostCallLimit {
  private active = 0
  private readonly waiting: (() => void)[] = []

  constructor(private readonly max: number) {}

  async run<T>(call: () => Promise<T>): Promise<T> {
    while (this.active >= this.max) {
      await new Promise<void>((resolve) => this.waiting.push(resolve))
    }
    this.active++
    try {
      return await call()
    } finally {
      this.active--
      this.waiting.shift()?.()
    }
  }
}

/**
 * The entries the mount's listings may buffer at once, in snapshots being read and in cursors
 * held between pages. Past it a listing fails `ENOMEM`, so guests cannot grow the host process
 * without bound by opening listings of large directories.
 */
export class ListingBudget {
  private used = 0

  constructor(private readonly maxEntries: number) {}

  charge(count: number): void {
    if (this.used + count > this.maxEntries) {
      throw new VfsErrnoError(Errno.ENOMEM, "The host mount's listing budget is used up")
    }
    this.used += count
  }

  release(count: number): void {
    this.used -= count
  }
}

/** How a directory entry shows in a listing: the number and kind `lookup` reports for it. */
export interface ListedEntry {
  readonly ino: InodeId
  readonly kind: NodeKind
}

export interface ListingSource {
  /** Read the directory, calling `onName` with each name as it is read. */
  readonly names: (onName: (name: Uint8Array) => void) => Promise<void>
  readonly describe: (name: HostName) => Promise<ListedEntry>
}

/** A snapshot and the budget it holds until it is released. */
export interface Snapshot {
  readonly entries: DirectoryEntry[]
  readonly charged: number
}

/**
 * Map `items` with at most `limit` calls at once. The first failure stops every worker, and the
 * map settles only once none is running, so no call outlives the directory handle it was given.
 */
async function mapUntilFailure<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = Array.from({ length: items.length })
  let next = 0
  let failed = false
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const index = next++
      try {
        out[index] = await fn(items[index]!)
      } catch (error) {
        failed = true
        throw error
      }
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, worker)
  const settled = await Promise.allSettled(workers)
  const rejected = settled.find((result) => result.status === "rejected")
  if (rejected) throw rejected.reason
  return out
}

/** An entry removed between the listing and its `lstat` is left out, as a live read would. */
async function describeEntry(
  source: ListingSource,
  name: Uint8Array,
): Promise<DirectoryEntry | undefined> {
  try {
    return { name, ...(await source.describe(toHostName(name))) }
  } catch (error) {
    if (isVfsErrnoError(error) && error.errno === Errno.ENOENT) return undefined
    throw error
  }
}

/**
 * One whole listing of a host directory, sorted bytewise. Each name is charged to `budget` as it
 * is read, so a directory past the budget fails `ENOMEM` before it is all in memory. The caller
 * releases the charge when it drops the snapshot.
 */
export async function snapshotListing(
  source: ListingSource,
  budget: ListingBudget,
): Promise<Snapshot> {
  const names: Uint8Array[] = []
  try {
    await source.names((name) => {
      budget.charge(1)
      names.push(name)
    })
    names.sort(compareBytes)
    const listed = await mapUntilFailure(names, LISTING_WORKERS, (name) =>
      describeEntry(source, name),
    )
    const entries = listed.filter((entry) => entry !== undefined)
    return { entries, charged: names.length }
  } catch (error) {
    budget.release(names.length)
    throw error
  }
}
