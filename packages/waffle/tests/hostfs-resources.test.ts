import { expect, test } from "bun:test"
import {
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { Errno, ROOT_CALLER } from "../vfs/index.js"
import { MutationKind, type InodeId } from "../vfs/types.js"
import { HostDirectoryDriver } from "../vfs/hostfs/driver.js"
import { HandleKind } from "../vfs/hostfs/host-calls.js"
import { hostCallsWith, rejectsWith, reportingInode } from "./support/hostfs-harness.js"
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
/** A listing budget smaller than one directory. */
const SMALL_BUDGET = 10
/** The mount root's handle and two files' read handles. */
const HELD_WITH_TWO_READS = 3
/** Lookups that race one host replacement. */
const RACING_LOOKUPS = 2
/** The root, two pinned directories and one read handle: every descriptor in use. */
const FULL_BUDGET = 4
/** The file that takes a removed file's inode number. */
const NEW_NAME = new Set(["new"])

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

function scratchDescriptorTargets(root: string): string[] {
  const targets: string[] = []
  const directory = "/proc/self/fd"
  for (const fd of readdirSync(directory)) {
    try {
      const target = readlinkSync(join(directory, fd))
      if (target === root || target.startsWith(`${root}/`)) targets.push(target)
    } catch (error) {
      // A descriptor can close between readdir and readlink, including readdir's own.
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue
      throw error
    }
  }
  targets.sort()
  return targets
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
  const root = realpathSync(path)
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
    expect(scratchDescriptorTargets(root)).toEqual([root, join(root, "d0")])
    expect((await driver.getattr(ROOT_CALLER, last)).kind).toBe("directory")
  } finally {
    await driver.release()
  }
  expect(await driver.hostDescriptorCount()).toBe(0)
  expect(scratchDescriptorTargets(root)).toEqual([])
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

hostTest("listings share one driver-wide cap on their directory reads and lstats", async (path) => {
  for (const dir of ["a", "b", "c"]) {
    mkdirSync(join(path, dir))
    for (let index = 0; index < LISTED_FILES; index++)
      writeFileSync(join(path, dir, `${index}`), "")
  }
  let running = 0
  let peak = 0
  const counted = async <T>(call: () => Promise<T>): Promise<T> => {
    running++
    peak = Math.max(peak, running)
    try {
      // A turn of the event loop, so every listing started together reaches its read first.
      await new Promise((resolve) => setImmediate(resolve))
      return await call()
    } finally {
      running--
    }
  }
  const calls = hostCallsWith(({ base }) => ({
    readdir: (dir, onName) => counted(() => base.readdir(dir, onName)),
    lstat: (dir, name) => counted(() => base.lstat(dir, name)),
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
      if ("kind" in handle && handle.kind === HandleKind.DATA && pause === undefined) {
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

hostTest(
  "a directory read stops at the listing budget, before it is all in memory",
  async (path) => {
    mkdirSync(join(path, "d"))
    for (let index = 0; index < LISTED_FILES; index++)
      writeFileSync(join(path, "d", `${index}`), "")
    let delivered = 0
    const calls = hostCallsWith(({ base }) => ({
      readdir: (dir, onName) =>
        base.readdir(dir, (name) => {
          delivered++
          onName(name)
        }),
    }))
    const driver = await HostDirectoryDriver.open(path, { calls, maxListingEntries: SMALL_BUDGET })
    try {
      const d = await lookupIno(driver, driver.rootInode, "d")
      await rejectsWith(listAll(driver, d), Errno.ENOMEM)
      // The name past the budget is refused as it arrives, and the read stops there.
      expect(delivered).toBe(SMALL_BUDGET + 1)
    } finally {
      await driver.release()
    }
  },
)

hostTest("release stops a running listing at its next host call", async (path) => {
  mkdirSync(join(path, "d"))
  for (let index = 0; index < LISTED_FILES; index++) writeFileSync(join(path, "d", `${index}`), "")
  let armed = false
  let released = false
  let paused = 0
  let startedAfterRelease = 0
  let open: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    open = resolve
  })
  let bothPaused: () => void = () => undefined
  const reached = new Promise<void>((resolve) => {
    bothPaused = resolve
  })
  const calls = hostCallsWith(({ base }) => ({
    lstat: async (dir, name) => {
      if (released) startedAfterRelease++
      if (armed && ++paused === LISTING_CALLS) bothPaused()
      if (armed) await gate
      return base.lstat(dir, name)
    },
  }))
  const driver = await HostDirectoryDriver.open(path, { calls })
  const d = await lookupIno(driver, driver.rootInode, "d")
  armed = true
  const listing = listAll(driver, d)
  await reached
  released = true
  const release = driver.release()
  open()
  await rejectsWith(listing, Errno.EIO)
  await release
  // Each worker finished the lstat it had started; neither started another.
  expect(startedAfterRelease).toBe(0)
  expect(await driver.hostDescriptorCount()).toBe(0)
})

hostTest("release stops a running directory read at its next name", async (path) => {
  mkdirSync(join(path, "d"))
  for (let index = 0; index < LISTED_FILES; index++) writeFileSync(join(path, "d", `${index}`), "")
  let delivered = 0
  let open: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    open = resolve
  })
  let reachedRead: () => void = () => undefined
  const reading = new Promise<void>((resolve) => {
    reachedRead = resolve
  })
  const calls = hostCallsWith(({ base }) => ({
    readdir: async (dir, onName) => {
      reachedRead()
      await gate
      return base.readdir(dir, (name) => {
        delivered++
        onName(name)
      })
    },
  }))
  const driver = await HostDirectoryDriver.open(path, { calls })
  const d = await lookupIno(driver, driver.rootInode, "d")
  const listing = listAll(driver, d)
  await reading
  const release = driver.release()
  open()
  await rejectsWith(listing, Errno.EIO)
  await release
  expect(delivered).toBe(1)
  expect(await driver.hostDescriptorCount()).toBe(0)
})

hostTest("release closes the read handles descriptions and revisions still hold", async (path) => {
  writeFileSync(join(path, "f.txt"), "f")
  writeFileSync(join(path, "g.txt"), "g")
  const driver = await HostDirectoryDriver.open(path)
  const f = await lookupIno(driver, driver.rootInode, "f.txt")
  await driver.openDescription(ROOT_CALLER, f, READ)
  const g = await lookupIno(driver, driver.rootInode, "g.txt")
  await driver.captureRevision(ROOT_CALLER, g)
  // The root and the two read handles.
  expect(await driver.hostDescriptorCount()).toBe(HELD_WITH_TWO_READS)
  await driver.release()
  expect(await driver.hostDescriptorCount()).toBe(0)
})

hostTest("a lookup during a directory's reopen leaves the reopen its handle", async (path) => {
  mkdirSync(join(path, "d"))
  writeFileSync(join(path, "d", "x"), "")
  let pauseNext = false
  let resume: () => void = () => undefined
  let reachedReopen: () => void = () => undefined
  const reopening = new Promise<void>((resolve) => {
    reachedReopen = resolve
  })
  const calls = hostCallsWith(({ base }) => ({
    openPath: async (dir, name) => {
      if (pauseNext && dec.decode(name) === "d") {
        pauseNext = false
        reachedReopen()
        await new Promise<void>((resolve) => {
          resume = resolve
        })
      }
      return base.openPath(dir, name)
    },
  }))
  const driver = await HostDirectoryDriver.open(path, { calls, maxUnpinnedDirHandles: 0 })
  // Nothing pins d, so its handle is closed as soon as the lookup settles.
  const d = await lookupIno(driver, driver.rootInode, "d")
  pauseNext = true
  const inside = lookupIno(driver, d, "x")
  await reopening
  // This lookup opens d too while the reopen is paused; its handle must not be the one d keeps.
  expect(await lookupIno(driver, driver.rootInode, "d")).toBe(d)
  resume()
  await inside
  await driver.release()
  expect(await driver.hostDescriptorCount()).toBe(0)
})

hostTest(
  "a record that holds a descriptor survives a changed birth time and leaks none",
  async (path) => {
    writeFileSync(join(path, "f"), "x")
    let shifted = false
    // overlayfs reports a new birth time after copy-up; the open descriptor proves the same file.
    const calls = hostCallsWith(({ base, nameOf }) => ({
      fstat: async (handle) => {
        const stat = await base.fstat(handle)
        if (!shifted || nameOf(handle) !== "f") return stat
        return { ...stat, birthtimeNs: stat.birthtimeNs + 1n }
      },
    }))
    const driver = await HostDirectoryDriver.open(path, { calls })
    try {
      const before = await driver.hostDescriptorCount()
      const ino = await lookupIno(driver, driver.rootInode, "f")
      driver.retainOpen(ino)
      await driver.openDescription(ROOT_CALLER, ino, READ)
      shifted = true
      expect(await lookupIno(driver, driver.rootInode, "f")).toBe(ino)
      driver.closeDescription(ino, READ)
      driver.releaseOpen(ino)
      expect(await driver.hostDescriptorCount()).toBe(before)
    } finally {
      await driver.release()
    }
  },
)

hostTest(
  "a reused host number gives the new object its own inode while the old one is held",
  async (path) => {
    writeFileSync(join(path, "old"), "old")
    const original = statSync(join(path, "old"), { bigint: true })
    const calls = hostCallsWith((tools) => reportingInode(tools, NEW_NAME, original.ino))
    const driver = await HostDirectoryDriver.open(path, { calls })
    try {
      const oldIno = await lookupIno(driver, driver.rootInode, "old")
      // A search-only open pins the record without a host descriptor, so the inode can be freed.
      driver.retainOpen(oldIno)
      // Another type tells the objects apart on every filesystem, birth times or not.
      unlinkSync(join(path, "old"))
      mkdirSync(join(path, "new"))
      const newIno = await lookupIno(driver, driver.rootInode, "new")
      expect(newIno).not.toBe(oldIno)
      expect(await lookupIno(driver, driver.rootInode, "new")).toBe(newIno)
      expect((await driver.getattr(ROOT_CALLER, newIno)).kind).toBe("directory")
      await rejectsWith(driver.getattr(ROOT_CALLER, oldIno), Errno.ENOENT)
      driver.releaseOpen(oldIno)
    } finally {
      await driver.release()
    }
  },
)

hostTest("lookups racing a host replacement give the new object one inode number", async (path) => {
  writeFileSync(join(path, "old"), "old")
  const original = statSync(join(path, "old"), { bigint: true })
  let arrived = 0
  let release: () => void = () => undefined
  const together = new Promise<void>((resolve) => {
    release = resolve
  })
  // Each lookup of the new object waits at its mount check until both have reached it.
  const calls = hostCallsWith((tools) => ({
    ...reportingInode(tools, NEW_NAME, original.ino),
    mountId: async (handle) => {
      const id = await tools.base.mountId(handle)
      if (tools.nameOf(handle) !== "new") return id
      if (++arrived === RACING_LOOKUPS) release()
      await together
      return id
    },
  }))
  const driver = await HostDirectoryDriver.open(path, { calls })
  try {
    const before = await driver.hostDescriptorCount()
    const oldIno = await lookupIno(driver, driver.rootInode, "old")
    driver.retainOpen(oldIno)
    unlinkSync(join(path, "old"))
    mkdirSync(join(path, "new"))
    const [first, second] = await Promise.all([
      lookupIno(driver, driver.rootInode, "new"),
      lookupIno(driver, driver.rootInode, "new"),
    ])
    expect(first).not.toBe(oldIno)
    expect(second).toBe(first)
    expect(await lookupIno(driver, driver.rootInode, "new")).toBe(first)
    // The root's handle and the new directory's one held handle.
    expect(await driver.hostDescriptorCount()).toBe(before + 1)
    driver.releaseOpen(oldIno)
  } finally {
    await driver.release()
  }
})

hostTest("a link the host made succeeds with every descriptor in use", async (path) => {
  mkdirSync(join(path, "a"))
  mkdirSync(join(path, "b"))
  writeFileSync(join(path, "a/f"), "f")
  const driver = await HostDirectoryDriver.open(path, { maxHostDescriptors: FULL_BUDGET })
  try {
    const a = await lookupIno(driver, driver.rootInode, "a")
    driver.retainOpen(a)
    const f = await lookupIno(driver, a, "f")
    driver.retainOpen(f)
    await driver.openDescription(ROOT_CALLER, f, READ)
    const b = await lookupIno(driver, driver.rootInode, "b")
    driver.retainOpen(b)
    expect(await driver.hostDescriptorCount()).toBe(FULL_BUDGET)
    const revision = (await driver.getattr(ROOT_CALLER, b)).dirRevision
    const linked = await driver.apply(ROOT_CALLER, {
      kind: MutationKind.LINK,
      parent: b,
      name: enc.encode("g"),
      targetIno: f,
    })
    expect(linked.inode?.ino).toBe(f)
    expect(linked.mutationSeq).toBe(1n)
    expect(readFileSync(join(path, "b/g"), "utf8")).toBe("f")
    expect((await driver.getattr(ROOT_CALLER, b)).dirRevision).not.toBe(revision)
    // A symlink needs a descriptor to read back what it made, so it fails before it makes it.
    const symlink = driver.apply(ROOT_CALLER, {
      kind: MutationKind.SYMLINK,
      parent: b,
      name: enc.encode("s"),
      target: enc.encode("g"),
      uid: ROOT_CALLER.uid,
      gid: ROOT_CALLER.gid,
    })
    await rejectsWith(symlink, Errno.ENFILE)
    expect(readdirSync(join(path, "b"))).toEqual(["g"])
    driver.closeDescription(f, READ)
    driver.releaseOpen(f)
    driver.releaseOpen(b)
    driver.releaseOpen(a)
  } finally {
    await driver.release()
  }
})

hostTest("a link never goes through a name the host has given to another object", async (path) => {
  writeFileSync(join(path, "f"), "original")
  linkSync(join(path, "f"), join(path, "f2"))
  const driver = await HostDirectoryDriver.open(path)
  try {
    const f = await lookupIno(driver, driver.rootInode, "f")
    expect(await lookupIno(driver, driver.rootInode, "f2")).toBe(f)
    // The first name the record knows now names a symlink, another object on every filesystem.
    unlinkSync(join(path, "f"))
    symlinkSync("elsewhere", join(path, "f"))
    await driver.apply(ROOT_CALLER, {
      kind: MutationKind.LINK,
      parent: driver.rootInode,
      name: enc.encode("g"),
      targetIno: f,
    })
    expect(readFileSync(join(path, "g"), "utf8")).toBe("original")
  } finally {
    await driver.release()
  }
})
