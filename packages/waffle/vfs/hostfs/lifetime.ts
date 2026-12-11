import { Errno, VfsErrnoError } from "../errno.js"

/**
 * Whether the mount still serves calls, and how many are running. A host call names a held
 * descriptor by number, as `/proc/self/fd/<fd>/<name>`, so a descriptor must stay open for as
 * long as any call may use it: a released mount refuses new calls and closes its descriptors
 * only once every running call has finished.
 */
export class MountLifetime {
  private running = 0
  private released = false
  private drained: Promise<void> | undefined
  private onDrained: (() => void) | undefined

  /** Run `call`, refused with `EIO` once the mount is released. */
  async run<T>(call: () => Promise<T>): Promise<T> {
    this.assertLive()
    this.running++
    try {
      return await call()
    } finally {
      this.running--
      if (this.running === 0) this.onDrained?.()
    }
  }

  /**
   * Fail `EIO` once the mount is released. A call that makes many host calls, like a listing,
   * checks before each one, so release waits for at most one more host call per running call.
   */
  assertLive(): void {
    if (this.released) throw new VfsErrnoError(Errno.EIO, "The host mount is released")
  }

  /** Refuse new calls, and resolve once the running ones have finished. */
  release(): Promise<void> {
    this.released = true
    this.drained ??=
      this.running === 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            this.onDrained = resolve
          })
    return this.drained
  }
}
