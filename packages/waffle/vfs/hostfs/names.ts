import { Errno, VfsErrnoError } from "../errno.js"
import { NAME_MAX } from "../types.js"

declare const hostNameBrand: unique symbol

/** One validated path component, as the host receives it. */
export type HostName = Buffer & { readonly [hostNameBrand]: true }

const SLASH = 0x2f
const NUL = 0x00
const DOT = 0x2e

function isDotName(name: Uint8Array): boolean {
  if (name.byteLength === 1) return name[0] === DOT
  return name.byteLength === 2 && name[0] === DOT && name[1] === DOT
}

/**
 * `name` as one host path component: not empty, not `.` or `..`, no `/` or NUL, and at most
 * `NAME_MAX` bytes. The VFS climbs `..` from driver records, so the host never sees it.
 */
export function toHostName(name: Uint8Array): HostName {
  if (name.byteLength === 0 || isDotName(name)) {
    throw new VfsErrnoError(Errno.EINVAL, "A host name must be one component")
  }
  if (name.byteLength > NAME_MAX) throw new VfsErrnoError(Errno.ENAMETOOLONG, "Name too long")
  if (name.includes(SLASH) || name.includes(NUL)) {
    throw new VfsErrnoError(Errno.EINVAL, "A host name holds no slash or NUL")
  }
  return Buffer.from(name) as HostName
}
