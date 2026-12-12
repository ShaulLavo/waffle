import { Errno, VfsErrnoError, isVfsErrnoError, type ErrnoCode } from "../errno.js"

/** Host `error.code`s and the guest errno each becomes. */
const HOST_ERRNO: Readonly<Record<string, ErrnoCode>> = {
  EPERM: Errno.EPERM,
  ENOENT: Errno.ENOENT,
  EIO: Errno.EIO,
  ENXIO: Errno.ENXIO,
  EACCES: Errno.EACCES,
  EBUSY: Errno.EBUSY,
  EEXIST: Errno.EEXIST,
  EXDEV: Errno.EXDEV,
  ENODEV: Errno.ENODEV,
  ENOTDIR: Errno.ENOTDIR,
  EISDIR: Errno.EISDIR,
  EINVAL: Errno.EINVAL,
  ENFILE: Errno.ENFILE,
  EMFILE: Errno.EMFILE,
  ETXTBSY: Errno.ETXTBSY,
  EFBIG: Errno.EFBIG,
  ENOSPC: Errno.ENOSPC,
  EROFS: Errno.EROFS,
  EMLINK: Errno.EMLINK,
  ENAMETOOLONG: Errno.ENAMETOOLONG,
  ENOTEMPTY: Errno.ENOTEMPTY,
  ELOOP: Errno.ELOOP,
  EOVERFLOW: Errno.EOVERFLOW,
  ENOTSUP: Errno.ENOTSUP,
  EOPNOTSUPP: Errno.ENOTSUP,
  // The driver's own ESTALE is internal: a guest sees the entry as gone.
  ESTALE: Errno.ENOENT,
}

function hostCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined
  return typeof error.code === "string" ? error.code : undefined
}

/** The host error code of `error`, when it carries one. */
export function isHostError(error: unknown, code: string): boolean {
  return hostCode(error) === code
}

/** `error` as the guest sees it. An unknown host code is `EIO`. */
export function toVfsError(error: unknown): VfsErrnoError {
  if (isVfsErrnoError(error)) return error
  const code = hostCode(error)
  const errno = code === undefined ? undefined : HOST_ERRNO[code]
  const message = error instanceof Error ? error.message : String(error)
  return new VfsErrnoError(errno ?? Errno.EIO, message)
}

/** Run a host call, turning a host failure into the guest's errno. */
export async function hostCall<T>(call: Promise<T>): Promise<T> {
  try {
    return await call
  } catch (error) {
    throw toVfsError(error)
  }
}

/** Whether `error` is the guest errno `errno`. */
export function isErrno(error: unknown, errno: number): boolean {
  return isVfsErrnoError(error) && error.errno === errno
}

/** An inode whose names no longer lead to it. */
export function changedOnHost(): VfsErrnoError {
  // Reported as removed, so the VFS walks the path again and finds what is there now.
  return new VfsErrnoError(Errno.ENOENT, "The host entry changed")
}
