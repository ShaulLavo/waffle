import type { InodeId } from "../types.js"

/** Host numbers below this pass through; mapped numbers fill `[2^52, 2^53)`. */
export const MAPPED_INODE_BASE = 1n << 52n
const MAPPED_INODE_END = 1n << 53n

function plainKey(dev: bigint, ino: bigint): string {
  return `${dev}:${ino}`
}

/**
 * Guest inode numbers for one mount. A host inode on the root's device with a number below 2^52
 * keeps it, so numbers are stable across remounts. Every other one, from a btrfs subvolume, an
 * overlay layer, a crossed mount or with a huge number, gets the next mapped number, kept for the
 * mount's life. Every number stays below 2^53, so it is exact as a JavaScript number.
 */
export class InodeNumbers {
  private readonly mapped = new Map<string, InodeId>()
  /** Host numbers reused while a guest still held the previous object's record. */
  private readonly renumbered = new Map<string, InodeId>()
  private nextMapped = MAPPED_INODE_BASE

  constructor(private readonly rootDev: bigint) {}

  number(dev: bigint, ino: bigint): InodeId {
    // Reuse under a held record is rare, so the common lookup builds no key.
    const renumbered =
      this.renumbered.size > 0 ? this.renumbered.get(plainKey(dev, ino)) : undefined
    if (renumbered !== undefined) return renumbered
    if (dev === this.rootDev && ino < MAPPED_INODE_BASE) return ino
    return this.mapKey(plainKey(dev, ino))
  }

  /**
   * The number of a host mount point the mount does not cross. It names an empty stand-in, not
   * the inode, so it never shares a record with the same inode reached inside the mount.
   */
  foreign(mountId: bigint, dev: bigint, ino: bigint): InodeId {
    return this.mapKey(`${mountId}@${dev}:${ino}`)
  }

  /**
   * A new number for the object the host now has at `(dev, ino)`, from then on what `number`
   * returns for it. The previous object's number stays with the record a guest still holds.
   */
  renumber(dev: bigint, ino: bigint): InodeId {
    const assigned = this.nextNumber()
    this.renumbered.set(plainKey(dev, ino), assigned)
    return assigned
  }

  private mapKey(key: string): InodeId {
    const known = this.mapped.get(key)
    if (known !== undefined) return known
    const assigned = this.nextNumber()
    this.mapped.set(key, assigned)
    return assigned
  }

  private nextNumber(): InodeId {
    if (this.nextMapped >= MAPPED_INODE_END) throw new RangeError("Mapped inode numbers ran out")
    return this.nextMapped++
  }
}
