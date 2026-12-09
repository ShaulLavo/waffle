import { MAX_EXTENT_ID } from "./format.js";

/**
 * The `kind` of each request the page posts to the OPFS I/O Worker. The page graph imports this
 * module, so it freezes with the global `Object.freeze` instead of the captured runtime intrinsic;
 * no guest code reaches it.
 */
export const OpfsIoKind = Object.freeze({
  OPEN: "open",
  PROVISION: "provision",
  READ: "read",
  READ_BATCH: "read-batch",
  READ_AHEAD: "read-ahead",
  WRITE_RUNS: "write-runs",
  WRITE_BATCH: "write-batch",
  READ_META: "read-meta",
  PUBLISH_ROOT: "publish-root",
  TRUNCATE_EXTENT: "truncate-extent",
  RECLAIM_EXTENT: "reclaim-extent",
  CLOSE: "close",
} as const);

/** Directory holding diskfs volumes in OPFS (`<root>/<workspace>`). */
export const DISKFS_OPFS_ROOT = "waffle-disks";

/** File a diskfs OPFS volume creates first and holds as its ownership lease. */
export const DISKFS_OPFS_META = "meta";

/** A diskfs OPFS extent file name: `e` and the extent ID in canonical decimal. */
const DISKFS_OPFS_EXTENT = /^e(0|[1-9]\d{0,9})$/;

/** Format an extent ID as its canonical OPFS file name (`e<id>`). */
export function opfsExtentFileName(extent: number): string {
  if (!Number.isInteger(extent) || extent < 0 || extent > MAX_EXTENT_ID) {
    throw new RangeError(`Invalid diskfs extent id: ${extent}`);
  }
  return `e${extent}`;
}

/** Whether `name` is a canonical diskfs OPFS extent file name (`e<id>` with u32 id). */
export function isDiskfsOpfsExtentName(name: string): boolean {
  const id = DISKFS_OPFS_EXTENT.exec(name)?.[1];
  return id !== undefined && Number(id) <= MAX_EXTENT_ID;
}
