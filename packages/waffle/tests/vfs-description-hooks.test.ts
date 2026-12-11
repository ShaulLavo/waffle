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

/** `driver` mounted at `/m` above a plain tmpfs root, and a root handle on it. */
async function mountAtM<Driver extends TmpfsDriver>(driver: Driver) {
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver: new TmpfsDriver({ rootMode: 0o755 }), type: "tmpfs" })
  const admin = await engine.openRoot("/", {}, ROOT_CALLER)
  await admin.mkdir("m")
  await admin.close()
  const mounted = await engine.mount({ at: "/m", driver, type: "tmpfs" })
  const root = await engine.openRoot("/m", {}, ROOT_CALLER)
  return { engine, driver, root, mountId: mounted.id }
}

async function mountRecording() {
  const mounted = await mountAtM(new RecordingTmpfs({ rootMode: 0o755 }))
  mounted.driver.take()
  return mounted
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

/** A hook that is not `async` and throws before returning a promise, when `refusing`. */
class SyncRefusingTmpfs extends TmpfsDriver {
  refusing = false

  openDescription(): Promise<void> {
    if (this.refusing) throw new VfsErrnoError(Errno.EACCES, "refused synchronously")
    return Promise.resolve()
  }
}

test("a hook that throws synchronously fails the open and releases what the open held", async () => {
  const { engine, driver, root, mountId } = await mountAtM(
    new SyncRefusingTmpfs({ rootMode: 0o755 }),
  )
  const held = await root.open("f", { access: "read", create: true })
  const ino = (await held.stat()).ino
  driver.refusing = true
  await expectErrno(root.open("f", { access: "read" }), Errno.EACCES)
  await expectErrno(reopenOpenFile(engine, held, { access: "read" }, ROOT_CALLER), Errno.EACCES)
  driver.refusing = false
  await root.unlink("f")
  await held.close()
  await expectErrno(driver.getattr(ROOT_CALLER, ino), Errno.ENOENT)
  await root.close()
  await expect(engine.unmount(mountId)).resolves.toBeUndefined()
})

/** A close hook that always throws; `getattr` waits on `gate` while one is set. */
class ThrowingCloseTmpfs extends TmpfsDriver {
  gate: Promise<void> | undefined
  readonly getattrEntered = Promise.withResolvers<void>()

  async openDescription(): Promise<void> {}

  closeDescription(): void {
    throw new Error("close hook failed")
  }

  override async getattr(context: CallerContext, inode: InodeId) {
    if (this.gate) {
      this.getattrEntered.resolve()
      await this.gate
    }
    return super.getattr(context, inode)
  }
}

test("a throwing close hook fails nothing and still releases the description", async () => {
  const { engine, driver, root, mountId } = await mountAtM(
    new ThrowingCloseTmpfs({ rootMode: 0o755 }),
  )
  const file = await root.open("f", { access: "write", create: true })
  const ino = (await file.stat()).ino
  await root.unlink("f")
  await file.close()
  // The orphan is reclaimed and the mount is idle.
  await expectErrno(driver.getattr(ROOT_CALLER, ino), Errno.ENOENT)
  await root.close()
  await expect(engine.unmount(mountId)).resolves.toBeUndefined()
})

/** A close hook that is async and rejects. */
class RejectingCloseTmpfs extends TmpfsDriver {
  async openDescription(): Promise<void> {}

  async closeDescription(): Promise<void> {
    throw new Error("async close hook failed")
  }
}

test("a rejecting async close hook fails nothing and leaves no unhandled rejection", async () => {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)
  process.on("unhandledRejection", onUnhandled)
  try {
    const { engine, driver, root, mountId } = await mountAtM(
      new RejectingCloseTmpfs({ rootMode: 0o755 }),
    )
    const file = await root.open("f", { access: "write", create: true })
    const ino = (await file.stat()).ino
    await root.unlink("f")
    await file.close()
    await expectErrno(driver.getattr(ROOT_CALLER, ino), Errno.ENOENT)
    await root.close()
    await expect(engine.unmount(mountId)).resolves.toBeUndefined()
    // A macrotask turn: an unhandled rejection from the hook would have been reported by now.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(unhandled).toEqual([])
  } finally {
    process.off("unhandledRejection", onUnhandled)
  }
})

test("an operation in flight at the last close keeps its result when the close hook throws", async () => {
  const { engine, driver, root, mountId } = await mountAtM(
    new ThrowingCloseTmpfs({ rootMode: 0o755 }),
  )
  const file = await root.open("f", { access: "write", create: true })
  const ino = (await file.stat()).ino
  const release = Promise.withResolvers<void>()
  driver.gate = release.promise
  const stat = file.stat()
  await driver.getattrEntered.promise
  // The last close returns at once; the release, and the hook, run when the stat finishes.
  await file.close()
  driver.gate = undefined
  release.resolve()
  expect((await stat).ino).toBe(ino)
  await root.unlink("f")
  await expectErrno(driver.getattr(ROOT_CALLER, ino), Errno.ENOENT)
  await root.close()
  await expect(engine.unmount(mountId)).resolves.toBeUndefined()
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

// A tmpfs open by name and its close settle in 23 turns, and a reopen and its close in 7, as
// before the hooks existed. An await added anywhere on these paths moves the pin; if another
// change moves it, check that the hooks still cost a hookless driver nothing before updating it.
const HOOKLESS_OPEN_TICKS = 23
const HOOKLESS_REOPEN_TICKS = 7
// Awaiting a settled hook costs one turn at an open by name and two at a reopen, whose refusal
// cleanup runs in an async helper.
const OPEN_HOOK_TICKS = 1
const REOPEN_HOOK_TICKS = 2

test("a driver without hooks pays no await for them at an open or a reopen", async () => {
  const hookless = await openAndReopenTicks(new TmpfsDriver({ rootMode: 0o755 }))
  expect(hookless).toEqual({ open: HOOKLESS_OPEN_TICKS, reopen: HOOKLESS_REOPEN_TICKS })
  const hooked = await openAndReopenTicks(new SettledHookTmpfs({ rootMode: 0o755 }))
  expect(hooked.open - hookless.open).toBe(OPEN_HOOK_TICKS)
  expect(hooked.reopen - hookless.reopen).toBe(REOPEN_HOOK_TICKS)
})
