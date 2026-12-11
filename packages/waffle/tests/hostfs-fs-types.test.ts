import { expect, test } from "bun:test"
import { FsMagic, hasCleanCtime, isAllowedFsType } from "../vfs/hostfs/fs-types.js"

// The values `linux/magic.h` (and ZFS and ntfs3, which define their own) give each type. A
// typo here would let a mount enter a type it should refuse, or refuse one it should allow.
const PINNED: Readonly<Record<keyof typeof FsMagic, bigint>> = {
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
}

test("filesystem magic numbers match linux/magic.h", () => {
  const actual: Readonly<Record<string, bigint>> = FsMagic
  expect(actual).toEqual(PINNED)
})

test("every storage type is allowed and no kernel interface is", () => {
  for (const [name, type] of Object.entries(FsMagic)) {
    expect([name, isAllowedFsType(type)]).toEqual([name, name !== "PROC"])
  }
  // sysfs, ramfs, debugfs and cgroup2 are refused like procfs.
  for (const type of [0x62656572n, 0x858458f6n, 0x64626720n, 0x63677270n]) {
    expect(isAllowedFsType(type)).toBe(false)
  }
})

test("ctime is trusted only on local disk filesystems", () => {
  const clean = Object.entries(FsMagic)
    .filter(([, type]) => hasCleanCtime(type))
    .map(([name]) => name)
    .toSorted()
  expect(clean).toEqual(["BCACHEFS", "BTRFS", "EXT4", "F2FS", "OVERLAY", "TMPFS", "XFS", "ZFS"])
})
