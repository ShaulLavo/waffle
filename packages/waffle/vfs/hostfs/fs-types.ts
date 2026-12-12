/**
 * Host filesystem types by their `statfs` `f_type`, as `linux/magic.h` and the filesystems' own
 * sources define them. `fs-types.test.ts` pins every value.
 */
export const FsMagic = {
  PROC: 0x9fa0n,
  EXT4: 0xef53n,
  XFS: 0x58465342n,
  BTRFS: 0x9123683en,
  TMPFS: 0x01021994n,
  OVERLAY: 0x794c7630n,
  ZFS: 0x2fc12fc1n,
  F2FS: 0xf2f52010n,
  BCACHEFS: 0xca451a4en,
  VFAT: 0x4d44n,
  EXFAT: 0x2011bab0n,
  NTFS3: 0x7366746en,
  SQUASHFS: 0x73717368n,
  EROFS: 0xe0f5e1e2n,
  ISO9660: 0x9660n,
  NFS: 0x6969n,
  CIFS: 0xff534d42n,
  SMB2: 0xfe534d42n,
  V9FS: 0x01021997n,
  FUSE: 0x65735546n,
} as const

/** ext2, ext3 and ext4 share one magic. */
const LOCAL_DISK_TYPES: readonly bigint[] = [
  FsMagic.EXT4,
  FsMagic.XFS,
  FsMagic.BTRFS,
  FsMagic.TMPFS,
  FsMagic.OVERLAY,
  FsMagic.ZFS,
  FsMagic.F2FS,
  FsMagic.BCACHEFS,
]

/** The types a mount root may have and `crossMounts` may enter: storage, never kernel interfaces. */
const ALLOWED_TYPES: ReadonlySet<bigint> = new Set(
  LOCAL_DISK_TYPES.concat([
    FsMagic.VFAT,
    FsMagic.EXFAT,
    FsMagic.NTFS3,
    FsMagic.SQUASHFS,
    FsMagic.EROFS,
    FsMagic.ISO9660,
    FsMagic.NFS,
    FsMagic.CIFS,
    FsMagic.SMB2,
    FsMagic.V9FS,
    FsMagic.FUSE,
  ]),
)

/** The types whose `ctime` changes with every content change, so a version can trust it. */
const CLEAN_CTIME_TYPES: ReadonlySet<bigint> = new Set(LOCAL_DISK_TYPES)

/**
 * The types whose birth time an object keeps for its life, so a different one is a different
 * object. overlayfs reports the real inode's, which changes at copy-up under the same number, and
 * network and FUSE filesystems take theirs from a server; those are compared by type alone.
 */
const STABLE_BIRTH_TIME_TYPES: ReadonlySet<bigint> = new Set([
  FsMagic.EXT4,
  FsMagic.XFS,
  FsMagic.BTRFS,
  FsMagic.TMPFS,
])

export function hasStableBirthTime(type: bigint): boolean {
  return STABLE_BIRTH_TIME_TYPES.has(type)
}

/**
 * Whether a new hard link reports the inode number of the file it links. overlayfs without an
 * index gives each name of a copied-up lower file an overlay inode of its own.
 */
export function linksKeepInodeNumber(type: bigint): boolean {
  return type !== FsMagic.OVERLAY
}

export function isAllowedFsType(type: bigint): boolean {
  return ALLOWED_TYPES.has(type)
}

export function hasCleanCtime(type: bigint): boolean {
  return CLEAN_CTIME_TYPES.has(type)
}

/** A type as `statfs` and `stat -f` print it, for error messages. */
export function formatFsType(type: bigint): string {
  return `0x${type.toString(16)}`
}
