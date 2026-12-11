import { compareBytes } from "../bytes.js"
import { isVfsErrnoError, Errno } from "../errno.js"
import type { DirectoryEntry, NodeKind } from "../types.js"
import type { HostStat } from "./host-calls.js"
import { toHostName, type HostName } from "./names.js"
import { hostKind } from "./records.js"

/**
 * The driver's own concurrent `lstat`s: half of libuv's default pool of four, so a listing never
 * takes every thread other file I/O and DNS need.
 */
const LISTING_STAT_CONCURRENCY = 2

export interface ListingSource {
  readonly names: () => Promise<readonly Uint8Array[]>
  readonly lstat: (name: HostName) => Promise<HostStat>
  readonly number: (stat: HostStat) => bigint
}

interface Listed {
  readonly name: Uint8Array
  readonly stat: HostStat
}

async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = Array.from({ length: items.length })
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++
      out[index] = await fn(items[index]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

/** An entry removed between the listing and its `lstat` is left out, as a live read would. */
async function statEntry(source: ListingSource, name: Uint8Array): Promise<Listed | undefined> {
  try {
    return { name, stat: await source.lstat(toHostName(name)) }
  } catch (error) {
    if (isVfsErrnoError(error) && error.errno === Errno.ENOENT) return undefined
    throw error
  }
}

function toEntry(source: ListingSource, listed: Listed): DirectoryEntry {
  const kind: NodeKind = hostKind(listed.stat.mode)
  return { name: listed.name, ino: source.number(listed.stat), kind }
}

/** One whole listing of a host directory, sorted bytewise, with each entry's number and kind. */
export async function snapshotListing(source: ListingSource): Promise<DirectoryEntry[]> {
  const names = Array.from(await source.names()).sort(compareBytes)
  const listed = await mapLimited(names, LISTING_STAT_CONCURRENCY, (name) =>
    statEntry(source, name),
  )
  return listed.filter((item) => item !== undefined).map((item) => toEntry(source, item))
}
