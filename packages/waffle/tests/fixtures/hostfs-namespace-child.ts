import assert from "node:assert/strict"
import { join } from "node:path"
import { Errno, VfsErrnoError } from "../../vfs/index.js"
import { HostDirectoryDriver } from "../../vfs/hostfs/driver.js"
import { guestList, guestRead, inHost, mountHost, rejectsWith } from "../support/hostfs-harness.js"

// Runs inside `unshare -Urm` after the parent's shell bound `other` at `root/sub`,
// `other/file.txt` at `root/bound.txt` and mounted ramfs at `root/ram`.
const base = process.argv[2]!
const root = join(base, "root")

const plain = await mountHost(root)
try {
  assert.equal((await plain.engine.statPath(inHost("sub"))).kind, "directory")
  assert.deepEqual(await guestList(plain.engine, inHost("sub")), [])
  await rejectsWith(plain.engine.statPath(inHost("sub/inner.txt")), Errno.ENOENT)
  await rejectsWith(guestRead(plain.engine, inHost("bound.txt")), Errno.EACCES)
  assert.deepEqual(await guestList(plain.engine, inHost("ram")), [])
  assert.equal(await guestRead(plain.engine, inHost("own.txt")), "own")
} finally {
  await plain.close()
}

const crossing = await mountHost(root, { crossMounts: true })
try {
  assert.deepEqual(await guestList(crossing.engine, inHost("sub")), ["file.txt", "inner.txt"])
  assert.equal(await guestRead(crossing.engine, inHost("bound.txt")), "other")
  // ramfs is not a storage type host mounts allow, so it stays empty even when crossing.
  assert.deepEqual(await guestList(crossing.engine, inHost("ram")), [])
} finally {
  await crossing.close()
}

await assert.rejects(HostDirectoryDriver.open(join(root, "ram")), (error: unknown) => {
  assert.ok(error instanceof VfsErrnoError)
  assert.equal(error.errno, Errno.ENOTSUP)
  assert.match(error.message, /0x858458f6/)
  return true
})
process.stdout.write("ok\n")
