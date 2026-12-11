import { expect, test } from "bun:test"
import { mkdirSync, readdirSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Errno, ROOT_CALLER } from "../vfs/index.js"
import type { InodeId } from "../vfs/types.js"
import { HostDirectoryDriver } from "../vfs/hostfs/driver.js"
import { hostCallsWith, rejectsWith } from "./support/hostfs-harness.js"
import { makeHostScratch } from "./support/host-tree.js"

const enc = new TextEncoder()
const dec = new TextDecoder()
const LINUX = process.platform === "linux"
const READ = { read: true, write: false, append: false } as const
/** Records pinned past a tiny record cap, and the lookups that churn past it. */
const PINNED_FILES = 4
const SMALL_RECORD_CAP = 5
const CHURN_LOOKUPS = 80
const CHURN_DESCRIPTORS = 64
const LISTED_FILES = 50
/** The driver-wide cap on concurrent listing calls. */
const LISTING_CALLS = 2
const CONCURRENT_LISTINGS = 3

/** A case on a fresh scratch directory, removed when it ends. */
function hostTest(title: string, body: (path: string) => Promise<void>): void {
  test.skipIf(!LINUX)(title, async () => {
    const scratch = makeHostScratch()
    try {
      await body(scratch.path)
    } finally {
      scratch.remove()
    }
  })
}

/** Descriptors this process has open, as the kernel counts them. */
function processDescriptors(): number {
  return readdirSync("/proc/self/fd").length
}

async function lookupIno(
  driver: HostDirectoryDriver,
  dir: InodeId,
  name: string,
): Promise<InodeId> {
  const found = await driver.lookup(ROOT_CALLER, dir, enc.encode(name))
  if (!found) throw new Error(`${name} not found`)
  return found.inode.ino
}

function listAll(driver: HostDirectoryDriver, dir: InodeId) {
  return driver.readDirectory(ROOT_CALLER, dir, {}, Number.MAX_SAFE_INTEGER)
}

hostTest("lookups past a full record table leak no host descriptors", async (path) => {
  for (let index = 0; index < PINNED_FILES; index++) writeFileSync(join(path, `f${index}`), "x")
  mkdirSync(join(path, "d0"))
  const baseline = processDescriptors()
  const driver = await HostDirectoryDriver.open(path, {
    maxUnpinnedRecords: SMALL_RECORD_CAP,
    maxHostDescriptors: CHURN_DESCRIPTORS,
  })
  try {
    // Search-only opens pin records without holding a descriptor.
    for (let index = 0; index < PINNED_FILES; index++) {
      driver.retainOpen(await lookupIno(driver, driver.rootInode, `f${index}`))
    }
    const before = await driver.hostDescriptorCount()
    let last: InodeId = 0n
    for (let round = 0; round < CHURN_LOOKUPS; round++) {
      last = await lookupIno(driver, driver.rootInode, "d0")
    }
    // The root and the one held handle of d0.
    expect(await driver.hostDescriptorCount()).toBe(before + 1)
    expect((await driver.getattr(ROOT_CALLER, last)).kind).toBe("directory")
  } finally {
    await driver.release()
  }
  expect(await driver.hostDescriptorCount()).toBe(0)
  expect(processDescriptors()).toBe(baseline)
})

hostTest("lookups keep the record table at its cap", async (path) => {
  const names = Array.from({ length: CHURN_LOOKUPS }, (_, index) => `f${index}`)
  for (const name of names) writeFileSync(join(path, name), "x")
  const driver = await HostDirectoryDriver.open(path, { maxUnpinnedRecords: SMALL_RECORD_CAP })
  try {
    const numbers: InodeId[] = []
    for (const name of names) numbers.push(await lookupIno(driver, driver.rootInode, name))
    // Nothing pins the first files, so the lookups after them dropped their records.
    await rejectsWith(driver.getattr(ROOT_CALLER, numbers[0]!), Errno.ENOENT)
    expect((await driver.getattr(ROOT_CALLER, numbers.at(-1)!)).kind).toBe("file")
    // A dropped record found again keeps its number.
    expect(await lookupIno(driver, driver.rootInode, names[0]!)).toBe(numbers[0]!)
  } finally {
    await driver.release()
  }
})

hostTest("a failed listing stops its lstat calls before it returns", async (path) => {
  mkdirSync(join(path, "d"))
  for (let index = 0; index < LISTED_FILES; index++) {
    writeFileSync(join(path, "d", `n${String(index).padStart(2, "0")}`), "")
  }
  let running = 0
  let startedAfterFailure = 0
  let failed = false
  const calls = hostCallsWith(({ base }) => ({
    lstat: async (dir, name) => {
      if (failed) startedAfterFailure++
      if (dec.decode(name) === "n00") {
        failed = true
        throw Object.assign(new Error("denied"), { code: "EACCES" })
      }
      running++
      try {
        return await base.lstat(dir, name)
      } finally {
        running--
      }
    },
  }))
  const driver = await HostDirectoryDriver.open(path, { calls })
  try {
    const d = await lookupIno(driver, driver.rootInode, "d")
    await rejectsWith(listAll(driver, d), Errno.EACCES)
    expect(running).toBe(0)
    // The other worker may start one more call before the failure reaches the listing (its
    // own lstat finishing is a host round trip, and the failure only microtasks), never more.
    expect(startedAfterFailure).toBeLessThanOrEqual(LISTING_CALLS - 1)
  } finally {
    await driver.release()
  }
})

hostTest("listings share one driver-wide cap on concurrent lstat calls", async (path) => {
  for (const dir of ["a", "b", "c"]) {
    mkdirSync(join(path, dir))
    for (let index = 0; index < LISTED_FILES; index++)
      writeFileSync(join(path, dir, `${index}`), "")
  }
  let running = 0
  let peak = 0
  const calls = hostCallsWith(({ base }) => ({
    lstat: async (dir, name) => {
      running++
      peak = Math.max(peak, running)
      try {
        return await base.lstat(dir, name)
      } finally {
        running--
      }
    },
  }))
  const driver = await HostDirectoryDriver.open(path, { calls })
  try {
    const dirs = await Promise.all(
      ["a", "b", "c"].map((dir) => lookupIno(driver, driver.rootInode, dir)),
    )
    const pages = await Promise.all(dirs.map((dir) => listAll(driver, dir)))
    expect(pages.map((page) => page.entries.length)).toEqual(
      Array.from({ length: CONCURRENT_LISTINGS }, () => LISTED_FILES),
    )
    expect(peak).toBeLessThanOrEqual(LISTING_CALLS)
  } finally {
    await driver.release()
  }
})

hostTest("listings past the entry budget fail ENOMEM until a cursor closes", async (path) => {
  for (const dir of ["a", "b"]) {
    mkdirSync(join(path, dir))
    for (let index = 0; index < LISTED_FILES; index++)
      writeFileSync(join(path, dir, `${index}`), "")
  }
  const driver = await HostDirectoryDriver.open(path, { maxListingEntries: LISTED_FILES + 1 })
  try {
    const a = await lookupIno(driver, driver.rootInode, "a")
    const b = await lookupIno(driver, driver.rootInode, "b")
    const held = await driver.readDirectory(ROOT_CALLER, a, {}, 1)
    expect(held.nextCursor).toBeDefined()
    await rejectsWith(listAll(driver, b), Errno.ENOMEM)
    driver.closeDirectoryCursor(held.nextCursor!)
    expect((await listAll(driver, b)).entries).toHaveLength(LISTED_FILES)
    // A listing read whole releases its charge at once.
    expect((await listAll(driver, b)).entries).toHaveLength(LISTED_FILES)
  } finally {
    await driver.release()
  }
})

hostTest("host moves that would make a directory its own ancestor are refused", async (path) => {
  mkdirSync(join(path, "A/B"), { recursive: true })
  for (const dir of ["C1", "C2", "C3"]) mkdirSync(join(path, dir))
  const driver = await HostDirectoryDriver.open(path, { maxUnpinnedDirHandles: 2 })
  try {
    const a = await lookupIno(driver, driver.rootInode, "A")
    const b = await lookupIno(driver, a, "B")
    renameSync(join(path, "A/B"), join(path, "B"))
    renameSync(join(path, "A"), join(path, "B/A"))
    await rejectsWith(driver.lookup(ROOT_CALLER, b, enc.encode("A")), Errno.ELOOP)
    expect((await driver.getDirectoryParent(a))?.parent).toBe(driver.rootInode)
    // Evict A and B, then reach A: its recorded name is gone, and nothing recurses.
    for (const dir of ["C1", "C2", "C3"]) await lookupIno(driver, driver.rootInode, dir)
    await rejectsWith(driver.lookup(ROOT_CALLER, a, enc.encode("x")), Errno.ENOENT)
    // A walk from the root finds both where they are now.
    const moved = await lookupIno(driver, driver.rootInode, "B")
    expect(await lookupIno(driver, moved, "A")).toBe(a)
  } finally {
    await driver.release()
  }
})

hostTest("a stat racing the last close of a file's handle still succeeds", async (path) => {
  writeFileSync(join(path, "f.txt"), "data")
  let pause: (() => void) | undefined
  let reached: () => void = () => undefined
  const paused = new Promise<void>((resolve) => {
    reached = resolve
  })
  const calls = hostCallsWith(({ base }) => ({
    fstat: async (handle) => {
      if ("kind" in handle && handle.kind === "data" && pause === undefined) {
        await new Promise<void>((resolve) => {
          pause = resolve
          reached()
        })
      }
      return base.fstat(handle)
    },
  }))
  const driver = await HostDirectoryDriver.open(path, { calls })
  try {
    const file = await lookupIno(driver, driver.rootInode, "f.txt")
    await driver.openDescription(ROOT_CALLER, file, READ)
    const stat = driver.getattr(ROOT_CALLER, file)
    await paused
    driver.closeDescription(file, READ)
    pause!()
    expect((await stat).size).toBe(4n)
  } finally {
    pause?.()
    await driver.release()
  }
})
