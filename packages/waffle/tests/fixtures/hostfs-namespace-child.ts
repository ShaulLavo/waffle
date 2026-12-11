import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { Errno, ROOT_CALLER, VfsErrnoError } from "../../vfs/index.js"
import { HostDirectoryDriver } from "../../vfs/hostfs/driver.js"
import { guestList, guestRead, inHost, mountHost, rejectsWith } from "../support/hostfs-harness.js"

// Runs inside `unshare -Urm` after the parent's shell bound `other` at `root/sub`,
// `other/file.txt` at `root/bound.txt`, `root/A` at `root/Abind`, `root/L` at `root/L/M/loop`
// and `root` at `root/rootbind`, and mounted ramfs at `root/ram`.
const base = process.argv[2]!
const root = join(base, "root")
const enc = new TextEncoder()
const dec = new TextDecoder()

/** Each name in the mount root's listing, with the number the listing gives it. */
async function listedNumbers(driver: HostDirectoryDriver): Promise<Map<string, bigint>> {
  const page = await driver.readDirectory(
    ROOT_CALLER,
    driver.rootInode,
    {},
    Number.MAX_SAFE_INTEGER,
  )
  return new Map(page.entries.map((entry) => [dec.decode(entry.name), entry.ino]))
}

/**
 * A file bound over itself after its lookup is the same inode on another host mount: its data
 * open checks the mount on the `O_PATH` handle and refuses it.
 */
async function dataOpenChecksMount(): Promise<void> {
  const driver = await HostDirectoryDriver.open(root)
  const own = join(root, "own.txt")
  try {
    const found = await driver.lookup(ROOT_CALLER, driver.rootInode, enc.encode("own.txt"))
    assert.ok(found)
    execFileSync("mount", ["--bind", own, own])
    const into = new Uint8Array(3)
    await rejectsWith(driver.readRange(ROOT_CALLER, found.inode.ino, 0n, into), Errno.ENOENT)
  } finally {
    execFileSync("umount", [own])
    await driver.release()
  }
}

await dataOpenChecksMount()

const plain = await mountHost(root)
try {
  assert.equal((await plain.engine.statPath(inHost("sub"))).kind, "directory")
  assert.deepEqual(await guestList(plain.engine, inHost("sub")), [])
  await rejectsWith(plain.engine.statPath(inHost("sub/inner.txt")), Errno.ENOENT)
  await rejectsWith(guestRead(plain.engine, inHost("bound.txt")), Errno.EACCES)
  assert.deepEqual(await guestList(plain.engine, inHost("ram")), [])
  assert.equal(await guestRead(plain.engine, inHost("own.txt")), "own")
  // A mount point not crossed has a number of its own, never the inode bound there, and the
  // listing shows the number stat does.
  const a = await plain.engine.statPath(inHost("A"))
  const abind = await plain.engine.statPath(inHost("Abind"))
  assert.notEqual(abind.ino, a.ino)
  assert.deepEqual(await guestList(plain.engine, inHost("Abind")), [])
  assert.deepEqual(await guestList(plain.engine, inHost("A")), ["a.txt"])
  const listed = await listedNumbers(plain.driver)
  assert.equal(listed.get("Abind"), abind.ino)
  assert.equal(listed.get("A"), a.ino)
  assert.equal(listed.get("sub"), (await plain.engine.statPath(inHost("sub"))).ino)
} finally {
  await plain.close()
}

const crossing = await mountHost(root, { crossMounts: true })
try {
  assert.deepEqual(await guestList(crossing.engine, inHost("sub")), ["file.txt", "inner.txt"])
  assert.equal(await guestRead(crossing.engine, inHost("bound.txt")), "other")
  // ramfs is not a storage type host mounts allow, so it stays empty even when crossing.
  assert.deepEqual(await guestList(crossing.engine, inHost("ram")), [])
  // The root, or an ancestor, reached again through a bind mount is refused, not linked below
  // itself.
  await rejectsWith(crossing.engine.statPath(inHost("rootbind")), Errno.EACCES)
  await rejectsWith(crossing.engine.statPath(inHost("L/M/loop")), Errno.EACCES)
  assert.deepEqual(await guestList(crossing.engine, inHost("L/M")), ["loop"])
} finally {
  await crossing.close()
}

/** The bind loop with every handle evicted: reopening L climbs its real parent and ends. */
async function evictedLoopEnds(): Promise<void> {
  const driver = await HostDirectoryDriver.open(root, {
    crossMounts: true,
    maxUnpinnedDirHandles: 2,
  })
  try {
    const look = async (dir: bigint, name: string) => {
      const found = await driver.lookup(ROOT_CALLER, dir, enc.encode(name))
      assert.ok(found, name)
      return found.inode.ino
    }
    const l = await look(driver.rootInode, "L")
    const m = await look(l, "M")
    await rejectsWith(driver.lookup(ROOT_CALLER, m, enc.encode("loop")), Errno.EACCES)
    assert.equal((await driver.getDirectoryParent(l))?.parent, driver.rootInode)
    for (const name of ["A", "sub", "rootbind"])
      await driver.lookup(ROOT_CALLER, driver.rootInode, enc.encode(name)).catch(() => undefined)
    assert.equal(await driver.lookup(ROOT_CALLER, l, enc.encode("x")), undefined)
  } finally {
    await driver.release()
  }
}

await evictedLoopEnds()

await assert.rejects(HostDirectoryDriver.open(join(root, "ram")), (error: unknown) => {
  assert.ok(error instanceof VfsErrnoError)
  assert.equal(error.errno, Errno.ENOTSUP)
  assert.match(error.message, /0x858458f6/)
  return true
})
process.stdout.write("ok\n")
