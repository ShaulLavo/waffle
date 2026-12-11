import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { Errno, ROOT_CALLER, VfsErrnoError } from "../../vfs/index.js"
import { HostDirectoryDriver } from "../../vfs/hostfs/driver.js"
import { FsMagic } from "../../vfs/hostfs/fs-types.js"
import type { PathHandle } from "../../vfs/hostfs/host-calls.js"
import {
  HOST_MOUNT,
  guestList,
  guestRead,
  hostCallsWith,
  inHost,
  mountHost,
  namesIn,
  rejectsWith,
  type MountedHost,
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
/** Outside opens a test makes to take a freed descriptor number. */
const TAKE_ATTEMPTS = 64
/** Event-loop turns an unmount gets to reach the driver's release. */
const REFUSAL_TURNS = 1000
/** The mode a guest create asks for. */
const CREATE_MODE = 0o644
/** `st_mode`'s file type field. */
const S_IFMT = 0o170000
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

/** The file the swap scenarios replace. */
const FILE_NAME = "f.txt"

/**
 * A file a host process replaces, by a symlink to an outside file or by a FIFO, between its
 * lookup and its data open. ext4 hands the freed inode number straight to the replacement, so
 * `fstat` on a handle opened by the file's name reports the removed file's number, as it would
 * there. The open checks identity, type included, on an `O_PATH` handle first, so nothing but
 * the file looked up is ever opened for data.
 */
async function swappedBeforeDataOpen(replace: (path: string, outside: string) => void) {
  await withTree(async ({ root, outside }) => {
    writeFileSync(join(root, FILE_NAME), "inside")
    const removed = statSync(join(root, FILE_NAME), { bigint: true })
    const opened: number[] = []
    const calls = hostCallsWith(({ base, nameOf }) => ({
      fstat: async (handle) => {
        const stat = await base.fstat(handle)
        return nameOf(handle) === FILE_NAME ? { ...stat, ino: removed.ino } : stat
      },
      reopenData: async (handle, mode) => {
        opened.push((await base.fstat(handle)).mode & S_IFMT)
        return base.reopenData(handle, mode)
      },
    }))
    const driver = await HostDirectoryDriver.open(root, { calls })
    try {
      const file = await lookupIn(driver, driver.rootInode, FILE_NAME)
      unlinkSync(join(root, FILE_NAME))
      replace(join(root, FILE_NAME), outside)
      await rejectsWith(driver.readRange(ROOT_CALLER, file, 0n, new Uint8Array(1)), Errno.ENOENT)
      assert.deepEqual(opened, [])
    } finally {
      await driver.release()
    }
  })
}

function symlinkSwapBeforeOpen(): Promise<void> {
  return swappedBeforeDataOpen((path, outside) => symlinkSync(join(outside, "secret.txt"), path))
}

function fifoSwapBeforeOpen(): Promise<void> {
  return swappedBeforeDataOpen((path) => {
    const made = spawnSync("mkfifo", [path])
    assert.equal(made.status, 0, String(made.stderr))
  })
}

/** Open `path` for writing and write to it; a refusal is fine, a write outside is the escape. */
async function writeIfOpened(
  engine: MountedHost["engine"],
  path: string,
  exclusive: boolean,
): Promise<void> {
  const options = { access: "write", create: true, exclusive, mode: CREATE_MODE } as const
  const file = await engine.openPath(path, options).catch((error: unknown) => {
    if (error instanceof VfsErrnoError) return undefined
    throw error
  })
  if (!file) return
  try {
    await file.write(enc.encode("planted"))
  } finally {
    await file.close()
  }
}

/**
 * A host process plants a symlink to a file outside at the name a guest create is about to make.
 * The create opens `O_CREAT|O_EXCL|O_NOFOLLOW`, so it fails instead of following the link, and the
 * guest then sees the symlink, which resolves in the guest namespace.
 */
async function symlinkPlantedBeforeCreate(): Promise<void> {
  await withTree(async ({ root, outside }) => {
    const secretPath = join(outside, "secret.txt")
    const secretMode = statSync(secretPath).mode
    const calls = hostCallsWith(({ base }) => ({
      create: async (dir, name, mode) => {
        symlinkSync(secretPath, join(root, dec.decode(name)))
        return base.create(dir, name, mode)
      },
    }))
    const host = await mountHost(root, { calls })
    try {
      await rejectsWith(
        host.engine.openPath(inHost("exclusive"), {
          access: "write",
          create: true,
          exclusive: true,
          mode: CREATE_MODE,
        }),
        Errno.EEXIST,
      )
      await writeIfOpened(host.engine, inHost("plain"), false)
    } finally {
      await host.close()
    }
    assert.equal(readFileSync(secretPath, "utf8"), SECRET)
    assert.equal(statSync(secretPath).mode, secretMode)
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
 * A host call paused at a directory handle. A test holds the call there while it tries to free
 * the handle's descriptor number and take it with an outside directory.
 */
class PausedCall {
  /** The number of the directory handle the paused call resolves its name in. */
  dirFd = -1
  readonly reached: Promise<void>
  private onReached: () => void = () => undefined
  private onResume: () => void = () => undefined
  private resumed = false

  constructor() {
    this.reached = new Promise((resolve) => {
      this.onReached = resolve
    })
  }

  async hold(dir: PathHandle): Promise<void> {
    this.dirFd = dir.fd
    const resume = new Promise<void>((resolve) => {
      this.onResume = resolve
    })
    this.onReached()
    if (!this.resumed) await resume
  }

  resume(): void {
    this.resumed = true
    this.onResume()
  }
}

/** Host calls that pause the `openPath` of `name` at `pause`. */
function pausingOpenOf(name: string, pause: PausedCall) {
  return hostCallsWith(({ base }) => ({
    openPath: async (dir, opened) => {
      if (dec.decode(opened) === name) await pause.hold(dir)
      return base.openPath(dir, opened)
    },
  }))
}

/**
 * Open `outside` until the process hands out `fd`, the lowest free numbers first, as any other
 * open in the process would take a freed number. Returns every descriptor opened.
 */
function takeNumber(fd: number, outside: string): number[] {
  const opened: number[] = []
  while (opened.length < TAKE_ATTEMPTS && !opened.includes(fd)) {
    opened.push(openSync(outside, "r"))
  }
  return opened
}

function closeNumbers(opened: readonly number[]): void {
  for (const fd of opened) closeSync(fd)
}

/**
 * A call paused on a directory handle while another call on the directory comes and goes, with
 * no handles kept idle. The handle stays open until the paused call finishes, so its number is
 * never free for another open to take and the paused call's name never resolves outside.
 */
async function descriptorReuseUnderEviction(): Promise<void> {
  await withTree(async ({ root, outside }) => {
    mkdirSync(join(root, "d"))
    writeFileSync(join(root, "d", "y"), "y")
    const pause = new PausedCall()
    const driver = await HostDirectoryDriver.open(root, {
      calls: pausingOpenOf("secret.txt", pause),
      maxUnpinnedDirHandles: 0,
    })
    let opened: number[] = []
    try {
      const d = await lookupIn(driver, driver.rootInode, "d")
      const paused = driver.lookup(ROOT_CALLER, d, enc.encode("secret.txt"))
      await pause.reached
      await lookupIn(driver, d, "y")
      await driver.hostDescriptorCount()
      opened = takeNumber(pause.dirFd, outside)
      assert.ok(!opened.includes(pause.dirFd), "a directory handle in use was closed")
      pause.resume()
      assert.equal(await paused, undefined)
    } finally {
      pause.resume()
      closeNumbers(opened)
      await driver.release()
    }
  })
}

/**
 * The driver released while a lookup is paused on its root handle. New calls are refused at
 * once, and the root handle stays open until the paused lookup finishes inside the root.
 */
async function releaseUnderPausedLookup(): Promise<void> {
  await withTree(async ({ root, outside }) => {
    const pause = new PausedCall()
    const driver = await HostDirectoryDriver.open(root, {
      calls: pausingOpenOf("secret.txt", pause),
    })
    let opened: number[] = []
    try {
      const paused = driver.lookup(ROOT_CALLER, driver.rootInode, enc.encode("secret.txt"))
      await pause.reached
      const releasing = driver.release()
      await rejectsWith(driver.getattr(ROOT_CALLER, driver.rootInode), Errno.EIO)
      opened = takeNumber(pause.dirFd, outside)
      assert.ok(!opened.includes(pause.dirFd), "the root handle closed under a lookup")
      pause.resume()
      assert.equal(await paused, undefined)
      await releasing
      assert.equal(await driver.hostDescriptorCount(), 0)
    } finally {
      pause.resume()
      closeNumbers(opened)
      await driver.release()
    }
  })
}

/** Yield to the event loop until the released driver refuses calls; false if it never does. */
async function untilRefusing(driver: HostDirectoryDriver): Promise<boolean> {
  for (let turn = 0; turn < REFUSAL_TURNS; turn++) {
    const refusing = await driver.getattr(ROOT_CALLER, driver.rootInode).then(
      () => false,
      (error: unknown) => error instanceof VfsErrnoError && error.errno === Errno.EIO,
    )
    if (refusing) return true
    await new Promise((resolve) => setImmediate(resolve))
  }
  return false
}

/**
 * The mount unmounted while a guest `stat` is paused inside it. Path walks take no mount
 * reference, so the engine releases the driver under the walk; the walk must still never read
 * outside the root through the freed root handle's number.
 */
async function unmountUnderPausedStat(): Promise<void> {
  await withTree(async ({ root, outside }) => {
    const pause = new PausedCall()
    const host = await mountHost(root, { calls: pausingOpenOf("secret.txt", pause) })
    let opened: number[] = []
    try {
      const stat = host.engine.statPath(inHost("secret.txt"))
      await pause.reached
      const unmounting = host.engine.unmount(host.mountId)
      assert.ok(await untilRefusing(host.driver), "the unmounted driver still serves calls")
      opened = takeNumber(pause.dirFd, outside)
      assert.ok(!opened.includes(pause.dirFd), "the root handle closed under a walk")
      pause.resume()
      await refused(stat, [Errno.ENOENT, Errno.EIO])
      await unmounting
    } finally {
      pause.resume()
      closeNumbers(opened)
      await host.close()
    }
  })
}

async function lookupIn(driver: HostDirectoryDriver, dir: bigint, name: string): Promise<bigint> {
  const found = await driver.lookup(ROOT_CALLER, dir, enc.encode(name))
  assert.ok(found, `${name} not found`)
  return found.inode.ino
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
  { name: "a file swapped for a FIFO before its open", run: fifoSwapBeforeOpen },
  { name: "a symlink planted before a create", run: symlinkPlantedBeforeCreate },
  { name: "a held directory moved out of the root", run: heldDirectoryMovedOut },
  { name: "an evicted directory swapped for a symlink", run: evictedDirectorySwapped },
  { name: "descriptors are not reused under eviction", run: descriptorReuseUnderEviction },
  { name: "release waits for a paused lookup", run: releaseUnderPausedLookup },
  { name: "unmount under a paused guest stat", run: unmountUnderPausedStat },
  { name: "submounts are not crossed by default", run: submountsNotCrossed },
  { name: "crossMounts enters only allowed filesystem types", run: crossMountsCheckType },
  { name: "a /proc that is not procfs refuses the mount", run: procMustBeProcfs },
  { name: "a disallowed root filesystem type refuses the mount", run: rootTypeMustBeAllowed },
  { name: "host FIFOs are never opened", run: specialFilesNeverOpened },
]
