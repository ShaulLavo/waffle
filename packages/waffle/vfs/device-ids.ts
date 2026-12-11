import { FIRST_FILESYSTEM_DEVICE } from "../core/filesystem.js"

// The `st_dev` of each filesystem instance (vfs/types.ts `FilesystemDriver.devId`). One counter
// serves every backend in the kernel's realm, so no two filesystems ever share a number and an
// inode number only has to be unique within its own filesystem, as on Linux. It starts above the
// numbers core/filesystem.ts `ReservedDevice` sets aside, and devfs takes its reserved one.

let nextDeviceId = BigInt(FIRST_FILESYSTEM_DEVICE)

/** A device number no other filesystem in this realm has taken. */
export function allocateDeviceId(): bigint {
  return nextDeviceId++
}
