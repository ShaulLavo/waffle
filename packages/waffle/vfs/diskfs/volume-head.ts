import { BLOCK_SIZE } from "../types.js";
import type { ExtentDisk, SelectVolumeRoot, VolumeHead } from "./disk.js";
import { CorruptDiskError } from "./format.js";

/**
 * `readVolumeHead` for a backend whose open excludes every other writer: no commit can land
 * between the reads, so reading one record at a time is a snapshot. Such a backend keeps no
 * storage format of its own beyond diskfs's superblock and root.
 */
export async function readVolumeHeadInOrder(
  disk: Pick<ExtentDisk, "read" | "readMeta">,
  selectRoot: SelectVolumeRoot,
): Promise<VolumeHead> {
  const slot0 = new Uint8Array(BLOCK_SIZE);
  const slot1 = new Uint8Array(BLOCK_SIZE);
  await disk.readMeta(0, slot0);
  await disk.readMeta(1, slot1);
  const address = selectRoot(slot0, slot1, undefined);
  if (!address) return { slot0, slot1 };
  const root = new Uint8Array(BLOCK_SIZE);
  try {
    await disk.read(address, root);
  } catch (err) {
    if (err instanceof CorruptDiskError) throw err;
    throw new CorruptDiskError("CORRUPT_DISK", `Missing root record block: ${String(err)}`);
  }
  return { slot0, slot1, root };
}
