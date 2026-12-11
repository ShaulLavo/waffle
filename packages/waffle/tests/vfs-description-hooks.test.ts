import { expect, test } from "bun:test"
import { reopenOpenFile } from "../vfs/engine-wasi-ops.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno, VfsErrnoError, type ErrnoCode } from "../vfs/errno.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import {
  ROOT_CALLER,
  type CallerContext,
  type DescriptionAccess,
  type InodeId,
} from "../vfs/types.js"
import { expectErrno } from "./support/driver-conformance.js"

// A driver's `openDescription` runs once for each new open file description, and
// `closeDescription` once at its final close, with the access captured at the open.

interface HookCall {
  readonly hook: "open" | "close"
  readonly inode: InodeId
  readonly access: DescriptionAccess
}

class RecordingTmpfs extends TmpfsDriver {
  readonly calls: HookCall[] = []
  refusal: ErrnoCode | undefined

  async openDescription(_context: CallerContext, inode: InodeId, access: DescriptionAccess) {
    this.calls.push({ hook: "open", inode, access })
    if (this.refusal !== undefined) throw new VfsErrnoError(this.refusal, "refused by the driver")
  }

  closeDescription(inode: InodeId, access: DescriptionAccess): void {
    this.calls.push({ hook: "close", inode, access })
  }

  /** The calls made since the last `take`. */
  take(): HookCall[] {
    return this.calls.splice(0)
  }
}

const READ_ONLY: DescriptionAccess = { read: true, write: false, append: false }
const WRITE_ONLY: DescriptionAccess = { read: false, write: true, append: false }
const READ_APPEND: DescriptionAccess = { read: true, write: true, append: true }
const NO_ACCESS: DescriptionAccess = { read: false, write: false, append: false }

/** A recording driver mounted at `/m` above a plain tmpfs root. */
async function mountRecording() {
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver: new TmpfsDriver({ rootMode: 0o755 }), type: "tmpfs" })
  const admin = await engine.openRoot("/", {}, ROOT_CALLER)
  await admin.mkdir("m")
  await admin.close()
  const driver = new RecordingTmpfs({ rootMode: 0o755 })
  const mounted = await engine.mount({ at: "/m", driver, type: "tmpfs" })
  const root = await engine.openRoot("/m", {}, ROOT_CALLER)
  driver.take()
  return { engine, driver, root, mountId: mounted.id }
}

test("each open admits a description with its access, and the final close passes it back", async () => {
  const { driver, root } = await mountRecording()
  const created = await root.open("f", { access: "write", create: true })
  const ino = (await created.stat()).ino
  await created.close()
  expect(driver.take()).toEqual([
    { hook: "open", inode: ino, access: WRITE_ONLY },
    { hook: "close", inode: ino, access: WRITE_ONLY },
  ])

  // A duplicate shares the description: no second admission, and only the last close ends it.
  const appending = await root.open("f", { access: "readwrite", append: true })
  const duplicate = await appending.duplicate()
  await appending.close()
  expect(driver.take()).toEqual([{ hook: "open", inode: ino, access: READ_APPEND }])
  await duplicate.close()
  expect(driver.take()).toEqual([{ hook: "close", inode: ino, access: READ_APPEND }])
  await root.close()
})

test("a search-only directory open is admitted with no access", async () => {
  const { driver, root } = await mountRecording()
  await root.mkdir("d")
  const dirIno = (await root.stat("d")).ino
  driver.take()
  const dir = await root.open("d", { access: "search", directory: true })
  await dir.close()
  expect(driver.take()).toEqual([
    { hook: "open", inode: dirIno, access: NO_ACCESS },
    { hook: "close", inode: dirIno, access: NO_ACCESS },
  ])
  await root.close()
})

test("reopening a descriptor admits a new description with the reopen's access", async () => {
  const { engine, driver, root } = await mountRecording()
  const held = await root.open("f", { access: "read", create: true })
  const ino = (await held.stat()).ino
  driver.take()
  const reopened = await reopenOpenFile(engine, held, { access: "write" }, ROOT_CALLER)
  await reopened.close()
  expect(driver.take()).toEqual([
    { hook: "open", inode: ino, access: WRITE_ONLY },
    { hook: "close", inode: ino, access: WRITE_ONLY },
  ])
  await held.close()
  expect(driver.take()).toEqual([{ hook: "close", inode: ino, access: READ_ONLY }])
  await root.close()
})

test("a refused admission fails the open and releases what the open held", async () => {
  const { engine, driver, root, mountId } = await mountRecording()
  const held = await root.open("f", { access: "read", create: true })
  const ino = (await held.stat()).ino
  driver.take()
  driver.refusal = Errno.EACCES
  await expectErrno(root.open("f", { access: "read" }), Errno.EACCES)
  await expectErrno(reopenOpenFile(engine, held, { access: "read" }, ROOT_CALLER), Errno.EACCES)
  // Each refused open was asked once and, never admitted, is never closed.
  expect(driver.take().map((call) => call.hook)).toEqual(["open", "open"])
  driver.refusal = undefined
  // With every name gone, closing the one admitted description reclaims the inode only if
  // neither refused open kept an open reference on it.
  await root.unlink("f")
  await held.close()
  await expectErrno(driver.getattr(ROOT_CALLER, ino), Errno.ENOENT)
  await root.close()
  // A leaked mount reference would make this unmount fail with EBUSY.
  await expect(engine.unmount(mountId)).resolves.toBeUndefined()
})

class ThrowingCloseTmpfs extends TmpfsDriver {
  async openDescription(): Promise<void> {}

  closeDescription(): void {
    throw new Error("close hook failed")
  }
}

test("a throwing close hook still releases the description's references", async () => {
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver: new TmpfsDriver({ rootMode: 0o755 }), type: "tmpfs" })
  const admin = await engine.openRoot("/", {}, ROOT_CALLER)
  await admin.mkdir("m")
  await admin.close()
  const driver = new ThrowingCloseTmpfs({ rootMode: 0o755 })
  const mounted = await engine.mount({ at: "/m", driver, type: "tmpfs" })
  const root = await engine.openRoot("/m", {}, ROOT_CALLER)
  const file = await root.open("f", { access: "write", create: true })
  const ino = (await file.stat()).ino
  await root.unlink("f")
  await expect(file.close()).rejects.toThrow("close hook failed")
  // The orphan is reclaimed and the mount is idle once the root description closes too.
  await expectErrno(driver.getattr(ROOT_CALLER, ino), Errno.ENOENT)
  await root.close().catch(() => {})
  await expect(engine.unmount(mounted.id)).resolves.toBeUndefined()
})

/** A driver whose `openDescription` returns an already-settled promise: one await to admit. */
class SettledHookTmpfs extends TmpfsDriver {
  openDescription(): Promise<void> {
    return Promise.resolve()
  }
}

/** Bounds a hang in `ticksToSettle`; an open settles in a few dozen turns. */
const MAX_TICKS = 10_000

/** Microtask turns until `work` settles. */
async function ticksToSettle(work: () => Promise<unknown>): Promise<number> {
  let settled = false
  const run = work().finally(() => {
    settled = true
  })
  let ticks = 0
  while (!settled && ticks < MAX_TICKS) {
    await Promise.resolve()
    ticks++
  }
  await run
  return ticks
}

/** Turns for an open by name and for a reopen of a held descriptor, each with its close. */
async function openAndReopenTicks(driver: TmpfsDriver) {
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver, type: "tmpfs" })
  const root = await engine.openRoot("/", {}, ROOT_CALLER)
  const held = await root.open("f", { access: "read", create: true })
  const open = await ticksToSettle(async () => {
    const file = await root.open("f", { access: "read" })
    await file.close()
  })
  const reopen = await ticksToSettle(async () => {
    const file = await reopenOpenFile(engine, held, { access: "read" }, ROOT_CALLER)
    await file.close()
  })
  await held.close()
  await root.close()
  return { open, reopen }
}

// Awaiting a settled hook costs one turn at an open by name and two at a reopen, whose refusal
// cleanup runs in an async helper. A driver without the hook skips both, so any extra await on
// the hookless path shrinks the difference.
const OPEN_HOOK_TICKS = 1
const REOPEN_HOOK_TICKS = 2

test("a driver without hooks pays no await for them at an open or a reopen", async () => {
  const hookless = await openAndReopenTicks(new TmpfsDriver({ rootMode: 0o755 }))
  const hooked = await openAndReopenTicks(new SettledHookTmpfs({ rootMode: 0o755 }))
  expect(hooked.open - hookless.open).toBe(OPEN_HOOK_TICKS)
  expect(hooked.reopen - hookless.reopen).toBe(REOPEN_HOOK_TICKS)
})
