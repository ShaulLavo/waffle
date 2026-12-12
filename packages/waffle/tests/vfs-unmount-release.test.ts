import { expect, test } from "bun:test"
import { VfsEngine } from "../vfs/engine.js"
import { Errno } from "../vfs/errno.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import { ROOT_CALLER } from "../vfs/types.js"
import { expectErrno } from "./support/driver-conformance.js"

const DIR_MODE = 0o755

/** tmpfs whose release never finishes, like a driver waiting on a host call that never returns. */
class StuckReleaseTmpfs extends TmpfsDriver {
  releaseStarted = false

  override release(): Promise<void> {
    this.releaseStarted = true
    return new Promise<void>(() => undefined)
  }
}

test("a driver release that never finishes holds back no other mutation", async () => {
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver: new TmpfsDriver({ rootMode: DIR_MODE }), type: "tmpfs" })
  const root = await engine.openRoot("/", {}, ROOT_CALLER)
  await root.mkdir("stuck")
  await root.mkdir("other")
  const stuck = new StuckReleaseTmpfs({ rootMode: DIR_MODE })
  const mounted = await engine.mount({ at: "/stuck", driver: stuck, type: "tmpfs" })

  let unmounted = false
  void engine.unmount(mounted.id).then(() => {
    unmounted = true
  })
  // Each of these is a serialized mutation queued behind the unmount.
  const other = await engine.mount({
    at: "/other",
    driver: new TmpfsDriver({ rootMode: DIR_MODE }),
    type: "tmpfs",
  })
  await root.mkdir("after")

  expect(stuck.releaseStarted).toBe(true)
  expect(unmounted).toBe(false)
  await expectErrno(engine.mount({ at: "/stuck", driver: stuck }), Errno.EBUSY)
  const ids = engine.listMounts().map((mount) => mount.id)
  expect(ids).toContain(other.id)
  expect(ids).not.toContain(mounted.id)
  await root.close()
})

test("a stuck final commit frees the queue and leaves the mount open for retry", async () => {
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver: new TmpfsDriver() })
  const root = await engine.openRoot("/")
  const driver = new TmpfsDriver()
  const mounted = await engine.mount({ at: "/disk", driver, createMountPoint: true })
  const started = Promise.withResolvers<void>()
  const unmount = engine.unmount(mounted.id, {
    commitTimeoutMs: 0,
    beforeDriverRelease: () => {
      started.resolve()
      return new Promise<void>(() => undefined)
    },
  })
  const failed = expectErrno(unmount, Errno.EIO)
  await started.promise
  await root.mkdir("other")
  await failed
  expect(engine.getDriverForMount(mounted.id)).toBe(driver)
  const reopened = await engine.openRoot("/disk")
  await reopened.mkdir("after")
  await reopened.close()
  await engine.unmount(mounted.id, { beforeDriverRelease: async () => {} })
  expect(engine.getDriverForMount(mounted.id)).toBeUndefined()
  await root.close()
})
