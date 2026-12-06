import { MAX_EXTENT_ID } from "./format.js";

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
