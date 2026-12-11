import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Errno, ROOT_CALLER, VfsErrnoError } from "../../vfs/index.js"
import { HostDirectoryDriver } from "../../vfs/hostfs/driver.js"
import { FsMagic } from "../../vfs/hostfs/fs-types.js"
import {
  HOST_MOUNT,
  guestList,
  guestRead,
  hostCallsWith,
  inHost,
  mountHost,
  namesIn,
  rejectsWith,
} from "./hostfs-harness.js"
import { makeHostScratch } from "./host-tree.js"

// Every route out of a host mount the containment rules close, as plain async checks, so the
// same scenarios run under Bun's test runner and under Node.

const enc = new TextEncoder()
const dec = new TextDecoder()
const SECRET = "SECRET"
/** sysfs, which host mounts never allow. */
const SYSFS_MAGIC = 0x62656572n
/** A handle on a directory as it is now, wherever it has moved. */
const INODE_BOUND = { binding: "inode" } as const
/** Directories, files in each and rounds of concurrent reads in the descriptor reuse check. */
const REUSE_DIRS = 4
const REUSE_FILES = 12
const REUSE_ROUNDS = 3
/** Added to a real mount id, for an entry the test places on another host mount. */
const FOREIGN_MOUNT_OFFSET = 1_000_000n

interface EscapeTree {
  /** The directory mounted at `HOST_MOUNT`. */
  readonly root: string
  /** Its sibling on the host, holding `secret.txt`, which no guest read may return. */
  readonly outside: string
}

async function withTree(body: (tree: EscapeTree) => Promise<void>): Promise<void> {
  const scratch = makeHostScratch("waffle-hostfs-escape-")
  const tree = { root: join(scratch.path, "root"), outside: join(scratch.path, "outside") }
  mkdirSync(tree.root)
  mkdirSync(tree.outside)
  writeFileSync(join(tree.outside, "secret.txt"), SECRET)
  try {
    await body(tree)
  } finally {
    scratch.remove()
  }
}

/** `promise` fails with one of `errnos`; a read that returns anything is an escape. */
async function refused(promise: Promise<unknown>, errnos: readonly number[]): Promise<void> {
  const outcome = await promise.then(
    (value: unknown) => ({ value }),
    (error: unknown) => ({ error }),
  )
  assert.ok("error" in outcome, `expected a refusal, got ${JSON.stringify(outcome)}`)
  assert.ok(outcome.error instanceof VfsErrnoError, String(outcome.error))
  assert.ok(errnos.includes(outcome.error.errno), outcome.error.message)
}

/** `..` climbs from driver records into the guest namespace and never reaches the host. */
async function dotDotStaysInGuest(): Promise<void> {
  await withTree(async ({ root }) => {
    writeFileSync(join(root, "inside.txt"), "inside")
    const host = await mountHost(root)
    try {
      const { engine } = host
      assert.deepEqual(await guestList(engine, inHost("..")), ["host"])
      await rejectsWith(engine.statPath(inHost("../outside/secret.txt")), Errno.ENOENT)
      await rejectsWith(engine.statPath(inHost("../../outside/secret.txt")), Errno.ENOENT)
      const cwd = await engine.retainDirectory(enc.encode(HOST_MOUNT))
      const up = await engine.openRoot("..", INODE_BOUND, ROOT_CALLER, cwd)
      assert.deepEqual(await namesIn(up), ["host"])
      await up.close()
      await engine.releaseRetainedDirectory(cwd)
      // The driver refuses every name that is not one component, so `..` never reaches the host.
      for (const bad of ["..", ".", "a/b", "a\0b", ""]) {
        await rejectsWith(
          host.driver.lookup(ROOT_CALLER, host.driver.rootInode, enc.encode(bad)),
          Errno.EINVAL,
        )
      }
    } finally {
      await host.close()
    }
  })
}

/** Host symlinks resolve in the guest namespace, so a target outside the root names guest paths. */
async function symlinksResolveInGuest(): Promise<void> {
  await withTree(async ({ root, outside }) => {
    const secretPath = join(outside, "secret.txt")
    symlinkSync(outside, join(root, "abs-dir"))
    symlinkSync(secretPath, join(root, "abs-file"))
    symlinkSync("../outside/secret.txt", join(root, "rel-file"))
    const host = await mountHost(root)
    try {
      const { engine } = host
      await rejectsWith(guestRead(engine, inHost("abs-dir/secret.txt")), Errno.ENOENT)
      await rejectsWith(guestRead(engine, inHost("rel-file")), Errno.ENOENT)
      const mounted = await engine.openRoot(HOST_MOUNT)
      assert.equal(dec.decode(await mounted.readlink("abs-file")), secretPath)
      await mounted.close()
      // A guest file at the host path is what the absolute link names.
      const guest = await engine.openRoot("/")
      await guest.mkdir(outside.slice(1), { recursive: true })
      const decoy = await guest.open(secretPath.slice(1), { access: "write", create: true })
      await decoy.write(enc.encode("decoy"))
      await decoy.close()
      await guest.close()
      assert.equal(await guestRead(engine, inHost("abs-file")), "decoy")
    } finally {
      await host.close()
    }
  })
}

/**
 * A host process swaps a directory on the walk for a symlink out of the root after the walk
 * passed it. The walk goes on through the handle it holds, and a new walk follows the symlink in
 * the guest namespace.
 */
async function symlinkSwapMidWalk(): Promise<void> {
  await withTree(async ({ root, outside }) => {
    mkdirSync(join(root, "a/b"), { recursive: true })
    writeFileSync(join(root, "a/b/file.txt"), "inside")
    mkdirSync(join(outside, "b"))
    writeFileSync(join(outside, "b/file.txt"), SECRET)
    let swapped = false
    const calls = hostCallsWith(({ base }) => ({
      openPath: async (dir, name) => {
        if (!swapped && dec.decode(name) === "b") {
          swapped = true
          renameSync(join(root, "a"), join(root, "a-old"))
          symlinkSync(outside, join(root, "a"))
        }
        return base.openPath(dir, name)
      },
    }))
    const host = await mountHost(root, { calls })
    try {
      assert.equal(await guestRead(host.engine, inHost("a/b/file.txt")), "inside")
      assert.ok(swapped)
      await rejectsWith(guestRead(host.engine, inHost("a/b/file.txt")), Errno.ENOENT)
    } finally {
      await host.close()
    }
  })
}

/** A file swapped for a symlink between its lookup and its open is never opened through the link. */
async function symlinkSwapBeforeOpen(): Promise<void> {
  await withTree(async ({ root, outside }) => {
    writeFileSync(join(root, "f.txt"), "inside")
    let swapped = false
    const calls = hostCallsWith(({ base }) => ({
      openRead: async (dir, name) => {
        if (!swapped && dec.decode(name) === "f.txt") {
          swapped = true
          unlinkSync(join(root, "f.txt"))
          symlinkSync(join(outside, "secret.txt"), join(root, "f.txt"))
        }
        return base.openRead(dir, name)
      },
    }))
    const host = await mountHost(root, { calls })
    try {
      await host.engine.statPath(inHost("f.txt"))
      await refused(guestRead(host.engine, inHost("f.txt")), [Errno.ENOENT, Errno.ELOOP])
      assert.ok(swapped)
    } finally {
      await host.close()
    }
  })
}

/**
 * A host process moves a held directory out of the root. As with a Linux bind mount, the guest
 * keeps the directory it holds, but `..` climbs to the parent the driver recorded, inside the root.
 */
async function heldDirectoryMovedOut(): Promise<void> {
  await withTree(async ({ root, outside }) => {
    mkdirSync(join(root, "held"))
    writeFileSync(join(root, "held/inner.txt"), "inner")
    writeFileSync(join(root, "sibling.txt"), "sibling")
    const host = await mountHost(root)
    try {
      const { engine } = host
      const cwd = await engine.retainDirectory(enc.encode(inHost("held")))
      renameSync(join(root, "held"), join(outside, "held-moved"))
      const up = await engine.openRoot("..", INODE_BOUND, ROOT_CALLER, cwd)
      assert.deepEqual(await namesIn(up), ["sibling.txt"])
      await up.close()
      const here = await engine.openRoot(".", INODE_BOUND, ROOT_CALLER, cwd)
      assert.equal(dec.decode((await here.readFile("inner.txt")).bytes), "inner")
      await here.close()
      await engine.releaseRetainedDirectory(cwd)
      await rejectsWith(engine.statPath(inHost("held")), Errno.ENOENT)
    } finally {
      await host.close()
    }
  })
}

/**
 * A directory whose handle was evicted is reopened by name. If a host process put a symlink out
 * of the root there meanwhile, the reopen sees another object and the walk starts again.
 */
async function evictedDirectorySwapped(): Promise<void> {
  await withTree(async ({ root, outside }) => {
    mkdirSync(join(root, "d"))
    writeFileSync(join(root, "d/x.txt"), "inside")
    mkdirSync(join(outside, "d"))
    writeFileSync(join(outside, "d/x.txt"), SECRET)
    let opens = 0
    const calls = hostCallsWith(({ base }) => ({
      openPath: async (dir, name) => {
        if (dec.decode(name) === "d" && ++opens === 2) {
          renameSync(join(root, "d"), join(root, "d-old"))
          symlinkSync(join(outside, "d"), join(root, "d"))
        }
        return base.openPath(dir, name)
      },
    }))
    const host = await mountHost(root, { calls, maxUnpinnedDirHandles: 0 })
    try {
      // The walk's reopen of `d` finds the symlink, not the directory it looked up.
      await rejectsWith(guestRead(host.engine, inHost("d/x.txt")), Errno.ENOENT)
      assert.equal(opens, 2)
      // A new walk sees the symlink and follows it in the guest namespace.
      await rejectsWith(guestRead(host.engine, inHost("d/x.txt")), Errno.ENOENT)
      assert.equal(opens, 3)
    } finally {
      await host.close()
    }
  })
}

/**
 * Many driver calls at once on directories nothing retains, whose handles are evicted as soon as
 * they idle. A handle closed under a call in flight would let its descriptor number be reused by
 * another open, and the call would resolve its name in that other directory.
 */
async function descriptorReuseUnderEviction(): Promise<void> {
  await withTree(async ({ root }) => {
    const dirs = Array.from({ length: REUSE_DIRS }, (_, index) => `d${index}`)
    const listings = dirs.map((dir) =>
      Array.from({ length: REUSE_FILES }, (_, index) => `${dir}-f${index}`).sort(),
    )
    for (const [index, dir] of dirs.entries()) {
      mkdirSync(join(root, dir))
      for (const name of listings[index]!) writeFileSync(join(root, dir, name), name)
    }
    const driver = await HostDirectoryDriver.open(root, { maxUnpinnedDirHandles: 0 })
    try {
      const inos = await Promise.all(dirs.map((dir) => lookupIn(driver, driver.rootInode, dir)))
      for (let round = 0; round < REUSE_ROUNDS; round++) {
        const found = await Promise.all(
          inos.flatMap((ino, index) => listings[index]!.map((name) => lookupIn(driver, ino, name))),
        )
        assert.equal(found.length, REUSE_DIRS * REUSE_FILES)
        const listed = await Promise.all(inos.map((ino) => listAll(driver, ino)))
        assert.deepEqual(listed, listings)
      }
    } finally {
      await driver.release()
    }
  })
}

async function lookupIn(driver: HostDirectoryDriver, dir: bigint, name: string): Promise<bigint> {
  const found = await driver.lookup(ROOT_CALLER, dir, enc.encode(name))
  assert.ok(found, `${name} not found`)
  return found.inode.ino
}

async function listAll(driver: HostDirectoryDriver, dir: bigint): Promise<string[]> {
  const page = await driver.readDirectory(ROOT_CALLER, dir, {}, Number.MAX_SAFE_INTEGER)
  return page.entries.map((entry) => dec.decode(entry.name)).sort()
}

function foreignCalls(foreignNames: ReadonlySet<string>, foreignType?: bigint) {
  return hostCallsWith(({ base, nameOf }) => ({
    mountId: async (handle) => {
      const real = await base.mountId(handle)
      const name = nameOf(handle)
      return name !== undefined && foreignNames.has(name) ? real + FOREIGN_MOUNT_OFFSET : real
    },
    statfsType: async (handle) => {
      const name = nameOf(handle)
      if (foreignType !== undefined && name !== undefined && foreignNames.has(name)) {
        return foreignType
      }
      return base.statfsType(handle)
    },
  }))
}

const FOREIGN_NAMES: ReadonlySet<string> = new Set(["sub", "bound.txt"])

function makeSubmountTree(root: string): void {
  mkdirSync(join(root, "sub"))
  writeFileSync(join(root, "sub/a.txt"), "a")
  writeFileSync(join(root, "bound.txt"), "bound")
}

/** A directory or file on another host mount is not entered by default. */
async function submountsNotCrossed(): Promise<void> {
  await withTree(async ({ root }) => {
    makeSubmountTree(root)
    const host = await mountHost(root, { calls: foreignCalls(FOREIGN_NAMES) })
    try {
      const { engine } = host
      assert.equal((await engine.statPath(inHost("sub"))).kind, "directory")
      assert.deepEqual(await guestList(engine, inHost("sub")), [])
      await rejectsWith(engine.statPath(inHost("sub/a.txt")), Errno.ENOENT)
      await rejectsWith(engine.statPath(inHost("bound.txt")), Errno.EACCES)
      await rejectsWith(guestRead(engine, inHost("bound.txt")), Errno.EACCES)
    } finally {
      await host.close()
    }
  })
}

/** `crossMounts` enters an allowed filesystem type and nothing else. */
async function crossMountsCheckType(): Promise<void> {
  await withTree(async ({ root }) => {
    makeSubmountTree(root)
    const allowed = await mountHost(root, {
      calls: foreignCalls(FOREIGN_NAMES),
      crossMounts: true,
    })
    try {
      assert.deepEqual(await guestList(allowed.engine, inHost("sub")), ["a.txt"])
      assert.equal(await guestRead(allowed.engine, inHost("bound.txt")), "bound")
    } finally {
      await allowed.close()
    }
    for (const type of [FsMagic.PROC, SYSFS_MAGIC]) {
      const host = await mountHost(root, {
        calls: foreignCalls(FOREIGN_NAMES, type),
        crossMounts: true,
      })
      try {
        assert.deepEqual(await guestList(host.engine, inHost("sub")), [])
        await rejectsWith(guestRead(host.engine, inHost("bound.txt")), Errno.EACCES)
      } finally {
        await host.close()
      }
    }
  })
}

/** A `/proc` that is not this process's procfs refuses the mount. */
async function procMustBeProcfs(): Promise<void> {
  await withTree(async ({ root }) => {
    for (const fake of ["/proc", "/proc/self/fd"] as const) {
      const calls = hostCallsWith(({ base }) => ({
        statfsProc: async (path) => (path === fake ? FsMagic.EXT4 : base.statfsProc(path)),
      }))
      await rejectsWith(HostDirectoryDriver.open(root, { calls }), Errno.ENOTSUP)
    }
    // A procfs of another PID namespace shows other descriptors under /proc/self/fd.
    const otherNamespace = hostCallsWith(({ base }) => ({
      statMagic: async (handle) => ({ ...(await base.statMagic(handle)), ino: 1n }),
    }))
    await rejectsWith(HostDirectoryDriver.open(root, { calls: otherNamespace }), Errno.ENOTSUP)
  })
}

/** A root on a filesystem type host mounts do not allow refuses the mount, naming the type. */
async function rootTypeMustBeAllowed(): Promise<void> {
  await withTree(async ({ root }) => {
    const calls = hostCallsWith(() => ({ statfsType: async () => SYSFS_MAGIC }))
    await assert.rejects(HostDirectoryDriver.open(root, { calls }), (error: unknown) => {
      assert.ok(error instanceof VfsErrnoError)
      assert.equal(error.errno, Errno.ENOTSUP)
      assert.match(error.message, /0x62656572/)
      return true
    })
  })
  // The real thing: procfs itself.
  await rejectsWith(HostDirectoryDriver.open("/proc/self"), Errno.ENOTSUP)
}

/** FIFOs are listed and stat but never opened, by the VFS or the driver, so no read hangs. */
async function specialFilesNeverOpened(): Promise<void> {
  await withTree(async ({ root }) => {
    const made = spawnSync("mkfifo", [join(root, "pipe")])
    assert.equal(made.status, 0, String(made.stderr))
    const host = await mountHost(root)
    try {
      assert.equal((await host.engine.statPath(inHost("pipe"))).kind, "fifo")
      assert.deepEqual(await guestList(host.engine, HOST_MOUNT), ["pipe"])
      await refused(guestRead(host.engine, inHost("pipe")), [Errno.ENOTSUP, Errno.ENXIO])
      const { driver } = host
      const pipe = await driver.lookup(ROOT_CALLER, driver.rootInode, enc.encode("pipe"))
      assert.ok(pipe)
      const into = new Uint8Array(1)
      await rejectsWith(driver.readRange(ROOT_CALLER, pipe.inode.ino, 0n, into), Errno.ENXIO)
      const read = { read: true, write: false, append: false }
      await rejectsWith(driver.openDescription(ROOT_CALLER, pipe.inode.ino, read), Errno.ENXIO)
    } finally {
      await host.close()
    }
  })
}

/** One escape route and the check that closes it. */
export interface EscapeScenario {
  readonly name: string
  readonly run: () => Promise<void>
}

export const ESCAPE_SCENARIOS: readonly EscapeScenario[] = [
  { name: "`..` across the mount root stays in the guest namespace", run: dotDotStaysInGuest },
  { name: "host symlinks resolve in the guest namespace", run: symlinksResolveInGuest },
  { name: "a directory swapped for a symlink mid-walk", run: symlinkSwapMidWalk },
  { name: "a file swapped for a symlink before its open", run: symlinkSwapBeforeOpen },
  { name: "a held directory moved out of the root", run: heldDirectoryMovedOut },
  { name: "an evicted directory swapped for a symlink", run: evictedDirectorySwapped },
  { name: "descriptors are not reused under eviction", run: descriptorReuseUnderEviction },
  { name: "submounts are not crossed by default", run: submountsNotCrossed },
  { name: "crossMounts enters only allowed filesystem types", run: crossMountsCheckType },
  { name: "a /proc that is not procfs refuses the mount", run: procMustBeProcfs },
  { name: "a disallowed root filesystem type refuses the mount", run: rootTypeMustBeAllowed },
  { name: "host FIFOs are never opened", run: specialFilesNeverOpened },
]
