import assert from "node:assert/strict"
import { existsSync, readFileSync, readdirSync, statSync, statfsSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { Errno, ROOT_CALLER } from "../../vfs/index.js"
import { FsMagic } from "../../vfs/hostfs/fs-types.js"
import {
  HOST_MOUNT,
  guestList,
  hostCallsWith,
  inHost,
  mountHost,
  rejectsWith,
} from "../support/hostfs-harness.js"

// Runs inside `unshare -Urm` after the parent's shell mounted an overlay of `lower` and `upper`
// at `merged`. Every file starts on the lower layer, so the guest's first change copies it up.
const base = process.argv[2]!
const root = join(base, "merged")
const secretPath = join(base, "outside/secret.txt")
const enc = new TextEncoder()
const dec = new TextDecoder()
const CHMOD_MODE = 0o600
const CREATE_MODE = 0o644
const PERMISSION_BITS = 0o7777

const host = await mountHost(root)
try {
  assert.equal(BigInt(statfsSync(root).type), FsMagic.OVERLAY)
  const guest = await host.engine.openRoot(HOST_MOUNT)
  const read = async (name: string) => dec.decode((await guest.readFile(name)).bytes)
  try {
    // A rename copies the file up, which gives it a new birth time under the same number. The
    // guest's search-only open pins its record without a host descriptor, and the file keeps
    // its number, as on Linux.
    const renamed = (await guest.stat("renamed")).ino
    host.driver.retainOpen(renamed)
    await guest.rename("renamed", "renamed2")
    assert.equal(await read("renamed2"), "renamed")
    assert.equal((await guest.stat("renamed2")).ino, renamed)
    host.driver.releaseOpen(renamed)
    assert.ok(!existsSync(join(root, "renamed")))

    // A no-replace rename of a file renames on an overlay, where a link would show another number.
    const moved = (await guest.stat("moved")).ino
    await guest.rename("moved", "moved2", { noReplace: true })
    assert.equal(await read("moved2"), "moved")
    assert.equal((await guest.stat("moved2")).ino, moved)
    assert.deepEqual(
      readdirSync(root).filter((name) => name.startsWith("moved")),
      ["moved2"],
    )

    // A link copies the file up; the new name reports its own number, and both names stay.
    await guest.link("linked", "linked2")
    assert.equal(await read("linked2"), "linked")
    assert.equal(await read("linked"), "linked")
    assert.equal(statSync(join(root, "linked")).nlink, 2)

    const chmodded = (await guest.stat("chmodded")).ino
    host.driver.retainOpen(chmodded)
    await guest.chmod("chmodded", CHMOD_MODE)
    const changed = await guest.stat("chmodded")
    assert.equal(changed.mode & PERMISSION_BITS, CHMOD_MODE)
    assert.equal(changed.ino, chmodded)
    host.driver.releaseOpen(chmodded)
    assert.equal(await read("chmodded"), "chmodded")

    // A file created in a lower directory copies the directory up.
    const made = await guest.open("d/new", { access: "write", create: true, mode: CREATE_MODE })
    await made.write(enc.encode("new"))
    await made.close()
    assert.deepEqual(await guestList(host.engine, inHost("d")), ["inner", "new"])

    // A read description held across another description's write, which copies the file up:
    // the file keeps its record, and both close every descriptor they opened.
    const { driver } = host
    const before = await driver.hostDescriptorCount()
    const reader = await guest.open("held", { access: "read" })
    const writer = await guest.open("held", { access: "write" })
    await writer.write(enc.encode("H"))
    await writer.close()
    const again = await driver.lookup(ROOT_CALLER, driver.rootInode, enc.encode("held"))
    assert.equal(again?.inode.ino, (await guest.stat("held")).ino)
    await reader.close()
    assert.equal(await driver.hostDescriptorCount(), before)
  } finally {
    await guest.close()
  }
} finally {
  await host.close()
}

// A host process plants a symlink at the name a create is about to make: the create fails
// instead of following it out of the overlay.
const planting = await mountHost(root, {
  calls: hostCallsWith(({ base: calls }) => ({
    create: async (dir, name, mode) => {
      symlinkSync(secretPath, join(root, dec.decode(name)))
      return calls.create(dir, name, mode)
    },
  })),
})
try {
  const options = { access: "write", create: true, exclusive: true, mode: CREATE_MODE } as const
  await rejectsWith(planting.engine.openPath(`${HOST_MOUNT}/planted`, options), Errno.EEXIST)
} finally {
  await planting.close()
}
assert.equal(readFileSync(secretPath, "utf8"), "SECRET")

console.log("ok")
