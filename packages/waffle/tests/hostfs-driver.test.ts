import { expect, test } from "bun:test"
import {
  chmodSync,
  linkSync,
  mkdirSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { Errno, ROOT_CALLER } from "../vfs/index.js"
import type { InodeId, PreparedMutation } from "../vfs/types.js"
import { HostDirectoryDriver } from "../vfs/hostfs/driver.js"
import { FsMagic } from "../vfs/hostfs/fs-types.js"
import { MAPPED_INODE_BASE } from "../vfs/hostfs/inode-numbers.js"
import {
  guestRead,
  hostCallsWith,
  inHost,
  mountHost,
  rejectsWith,
} from "./support/hostfs-harness.js"
import { makeHostScratch } from "./support/host-tree.js"

const enc = new TextEncoder()
const dec = new TextDecoder()
const LINUX = process.platform === "linux"
const READ = { read: true, write: false, append: false } as const
const WRITE = { read: false, write: true, append: false } as const
/** Past git's racy window, so a capture of an untouched file proves its bytes. */
const LATER_NS = 10_000_000_000n
const MAPPED_INODE_END = MAPPED_INODE_BASE * 2n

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

async function lookupIno(driver: HostDirectoryDriver, name: string): Promise<InodeId> {
  const found = await driver.lookup(ROOT_CALLER, driver.rootInode, enc.encode(name))
  if (!found) throw new Error(`${name} not found`)
  return found.inode.ino
}

hostTest("the mount needs Linux, an absolute path and a directory", async (path) => {
  writeFileSync(join(path, "file.txt"), "x")
  const darwin = hostCallsWith(() => ({ platform: "darwin" }))
  const refusal = HostDirectoryDriver.open(path, { calls: darwin })
  await rejectsWith(refusal, Errno.ENOTSUP)
  expect(refusal).rejects.toThrow(/darwin/)
  await rejectsWith(HostDirectoryDriver.open("relative/dir"), Errno.EINVAL)
  await rejectsWith(HostDirectoryDriver.open(join(path, "missing")), Errno.ENOENT)
  await rejectsWith(HostDirectoryDriver.open(join(path, "file.txt")), Errno.ENOTDIR)
})

hostTest(
  "stat shows the mount's device, host numbers, mapped owners and no setuid",
  async (path) => {
    writeFileSync(join(path, "tool"), "#!/bin/sh\n")
    chmodSync(join(path, "tool"), 0o4755)
    mkdirSync(join(path, "shared"))
    chmodSync(join(path, "shared"), 0o2755)
    const host = await mountHost(path)
    try {
      const tool = await host.engine.statPath(inHost("tool"))
      expect(tool.dev).toBe(host.driver.devId)
      expect(tool.ino).toBe(BigInt(statSync(join(path, "tool")).ino))
      expect(tool.mode).toBe(0o755)
      expect([tool.uid, tool.gid]).toEqual([1000, 1000])
      expect((await host.engine.statPath(inHost("shared"))).mode).toBe(0o2755)
    } finally {
      await host.close()
    }
    const owned = await mountHost(path, { owner: { uid: 501, gid: 20 } })
    try {
      const tool = await owned.engine.statPath(inHost("tool"))
      expect([tool.uid, tool.gid]).toEqual([501, 20])
    } finally {
      await owned.close()
    }
  },
)

hostTest("inodes on other devices or with huge numbers map below 2^53, stably", async (path) => {
  for (const name of ["plain", "other-dev", "huge"]) writeFileSync(join(path, name), name)
  const shift = (name: string | undefined) => {
    if (name === "other-dev") return { dev: 1n, ino: 0n }
    if (name === "huge") return { dev: 0n, ino: 1n << 60n }
    return { dev: 0n, ino: 0n }
  }
  const calls = hostCallsWith(({ base, nameOf }) => ({
    fstat: async (handle) => {
      const stat = await base.fstat(handle)
      const delta = shift(nameOf(handle))
      return { ...stat, dev: stat.dev + delta.dev, ino: stat.ino + delta.ino }
    },
    lstat: async (dir, name) => {
      const stat = await base.lstat(dir, name)
      const delta = shift(dec.decode(name))
      return { ...stat, dev: stat.dev + delta.dev, ino: stat.ino + delta.ino }
    },
  }))
  const host = await mountHost(path, { calls })
  try {
    const plain = await host.engine.statPath(inHost("plain"))
    expect(plain.ino).toBe(BigInt(statSync(join(path, "plain")).ino))
    const mapped: bigint[] = []
    for (const name of ["other-dev", "huge"]) {
      const ino = (await host.engine.statPath(inHost(name))).ino
      expect(ino >= MAPPED_INODE_BASE && ino < MAPPED_INODE_END).toBe(true)
      expect((await host.engine.statPath(inHost(name))).ino).toBe(ino)
      mapped.push(ino)
    }
    expect(mapped[0]).not.toBe(mapped[1])
    expect(await guestRead(host.engine, inHost("huge"))).toBe("huge")
  } finally {
    await host.close()
  }
})

hostTest(
  "versions hold while the host file is unchanged and move when it changes",
  async (path) => {
    const file = join(path, "f.txt")
    writeFileSync(file, "one")
    const host = await mountHost(path)
    try {
      const first = await host.engine.statPath(inHost("f.txt"))
      const again = await host.engine.statPath(inHost("f.txt"))
      expect(again.version).toEqual(first.version)
      writeFileSync(file, "two, longer")
      const written = await host.engine.statPath(inHost("f.txt"))
      expect(written.version.content).not.toBe(first.version.content)
      expect(written.version.file).toBe(first.version.file)
      chmodSync(file, 0o600)
      const chmodded = await host.engine.statPath(inHost("f.txt"))
      expect(chmodded.version.metadata).not.toBe(written.version.metadata)
    } finally {
      await host.close()
    }
  },
)

hostTest("a host change fails a revision read with ESTALE", async (path) => {
  writeFileSync(join(path, "f.txt"), "captured")
  const host = await mountHost(path)
  try {
    const root = await host.engine.openRoot(inHost(""))
    const revision = await root.openRevision("f.txt")
    const into = new Uint8Array(8)
    expect(await revision.read(into, 0n)).toBe(8)
    writeFileSync(join(path, "f.txt"), "rewritten on the host")
    await rejectsWith(revision.read(into, 0n), Errno.ESTALE)
    await revision.close()
    await root.close()
  } finally {
    await host.close()
  }
})

hostTest(
  "a capture is reusable only past the racy window, on a filesystem with clean ctime",
  async (path) => {
    writeFileSync(join(path, "f.txt"), "bytes")
    const capture = async (calls: Parameters<typeof hostCallsWith>[0]) => {
      const driver = await HostDirectoryDriver.open(path, { calls: hostCallsWith(calls) })
      try {
        const ino = await lookupIno(driver, "f.txt")
        const revision = await driver.captureRevision(ROOT_CALLER, ino)
        driver.releaseRevision(revision)
        return revision.reusable
      } finally {
        await driver.release()
      }
    }
    expect(await capture(() => ({}))).toBe(false)
    const later = ({ base }: { base: { now(): bigint } }) => ({
      now: () => base.now() + LATER_NS,
    })
    expect(await capture(later)).toBe(true)
    const vfat = (tools: Parameters<typeof later>[0]) => ({
      ...later(tools),
      statfsType: async () => FsMagic.VFAT,
    })
    expect(await capture(vfat)).toBe(false)
  },
)

hostTest("an inode replaced on the host is never read in its place", async (path) => {
  writeFileSync(join(path, "f.txt"), "looked up")
  writeFileSync(join(path, "other.txt"), "replacement")
  const driver = await HostDirectoryDriver.open(path)
  try {
    const ino = await lookupIno(driver, "f.txt")
    renameSync(join(path, "other.txt"), join(path, "f.txt"))
    const into = new Uint8Array(16)
    await rejectsWith(driver.readRange(ROOT_CALLER, ino, 0n, into), Errno.ENOENT)
    await rejectsWith(driver.getattr(ROOT_CALLER, ino), Errno.ENOENT)
    const replaced = await lookupIno(driver, "f.txt")
    expect(replaced).not.toBe(ino)
    expect(await driver.readRange(ROOT_CALLER, replaced, 0n, into)).toBe(11)
  } finally {
    await driver.release()
  }
})

hostTest("the driver itself refuses every mutation and write open with EROFS", async (path) => {
  writeFileSync(join(path, "f.txt"), "x")
  const driver = await HostDirectoryDriver.open(path)
  try {
    const ino = await lookupIno(driver, "f.txt")
    const unlink = { kind: "unlink", parent: driver.rootInode, name: enc.encode("f.txt") }
    await rejectsWith(driver.apply(ROOT_CALLER, unlink as unknown as PreparedMutation), Errno.EROFS)
    await rejectsWith(driver.openDescription(ROOT_CALLER, ino, WRITE), Errno.EROFS)
    await rejectsWith(
      driver.openDescription(ROOT_CALLER, ino, { ...READ, append: true }),
      Errno.EROFS,
    )
    await rejectsWith(
      driver.lookup(ROOT_CALLER, driver.rootInode, enc.encode("a".repeat(256))),
      Errno.ENAMETOOLONG,
    )
  } finally {
    await driver.release()
  }
})

hostTest("the descriptor budget evicts idle handles, then fails ENFILE", async (path) => {
  const dirs = Array.from({ length: 6 }, (_, index) => `d${index}`)
  for (const dir of dirs) {
    mkdirSync(join(path, dir))
    writeFileSync(join(path, dir, "f.txt"), dir)
  }
  const host = await mountHost(path, { maxHostDescriptors: 6, maxUnpinnedDirHandles: 1 })
  try {
    for (let round = 0; round < 3; round++) {
      for (const dir of dirs) {
        expect(await guestRead(host.engine, inHost(`${dir}/f.txt`))).toBe(dir)
      }
    }
    // The root and one idle directory.
    expect(await host.driver.hostDescriptorCount()).toBe(2)
    // Each open file holds a read handle. A walk briefly needs its directory and an O_PATH
    // handle, and the data open another O_PATH handle to check before it reopens. Four fit
    // beside the root, and the fifth walk runs out.
    const open = []
    for (const dir of dirs.slice(0, 4)) {
      open.push(await host.engine.openPath(inHost(`${dir}/f.txt`), READ_OPEN))
    }
    await rejectsWith(host.engine.openPath(inHost("d4/f.txt"), READ_OPEN), Errno.ENFILE)
    await open.shift()!.close()
    open.push(await host.engine.openPath(inHost("d4/f.txt"), READ_OPEN))
    for (const file of open) await file.close()
    // Making room for the last open closed the idle directory; only the root is left.
    expect(await host.driver.hostDescriptorCount()).toBe(1)
  } finally {
    await host.close()
  }
})

hostTest("a host EMFILE closes idle handles and retries once", async (path) => {
  mkdirSync(join(path, "a"))
  writeFileSync(join(path, "b.txt"), "b")
  let failures = 0
  const calls = hostCallsWith(({ base }) => ({
    openPath: async (dir, name) => {
      if (dec.decode(name) === "b.txt" && failures === 0) {
        failures++
        throw Object.assign(new Error("too many open files"), { code: "EMFILE" })
      }
      return base.openPath(dir, name)
    },
  }))
  const host = await mountHost(path, { calls })
  try {
    await host.engine.statPath(inHost("a"))
    expect(await host.driver.hostDescriptorCount()).toBe(2)
    expect(await guestRead(host.engine, inHost("b.txt"))).toBe("b")
    expect(failures).toBe(1)
    expect(await host.driver.hostDescriptorCount()).toBe(1)
  } finally {
    await host.close()
  }
})

hostTest("records past the cap are dropped and found again with their numbers", async (path) => {
  const names = Array.from({ length: 20 }, (_, index) => `f${index}`)
  for (const name of names) writeFileSync(join(path, name), name)
  const host = await mountHost(path, { maxUnpinnedRecords: 4 })
  try {
    const first = await Promise.all(
      names.map(async (name) => (await host.engine.statPath(inHost(name))).ino),
    )
    for (const [index, name] of names.entries()) {
      expect((await host.engine.statPath(inHost(name))).ino).toBe(first[index]!)
      expect(await guestRead(host.engine, inHost(name))).toBe(name)
    }
  } finally {
    await host.close()
  }
})

hostTest("hard links share one inode, and an unlinked open file stays readable", async (path) => {
  writeFileSync(join(path, "a.txt"), "shared")
  linkSync(join(path, "a.txt"), join(path, "b.txt"))
  const host = await mountHost(path)
  try {
    const a = await host.engine.statPath(inHost("a.txt"))
    const b = await host.engine.statPath(inHost("b.txt"))
    expect(a.ino).toBe(b.ino)
    expect(a.nlink).toBe(2n)
    const links = await host.driver.getParentLinks(a.ino)
    expect(links.links.map((link) => dec.decode(link.name)).toSorted()).toEqual(["a.txt", "b.txt"])

    const open = await host.engine.openPath(inHost("a.txt"), READ_OPEN)
    unlinkSync(join(path, "a.txt"))
    unlinkSync(join(path, "b.txt"))
    const into = new Uint8Array(6)
    expect(await open.read(into)).toBe(6)
    expect(dec.decode(into)).toBe("shared")
    expect((await open.stat()).nlink).toBe(0n)
    await open.close()
    await rejectsWith(host.engine.statPath(inHost("a.txt")), Errno.ENOENT)
  } finally {
    await host.close()
  }
})

hostTest("a listing pages from one snapshot of the host directory", async (path) => {
  for (const name of ["a", "b", "c"]) writeFileSync(join(path, name), name)
  utimesSync(path, 0, 0)
  const host = await mountHost(path)
  try {
    const root = await host.engine.openRoot(inHost(""))
    const pages = root.readdir(".", { pageEntries: 1 })[Symbol.asyncIterator]()
    const first = await pages.next()
    writeFileSync(join(path, "0-new"), "new")
    const seen = [first]
    for (let page = await pages.next(); !page.done; page = await pages.next()) seen.push(page)
    const names = seen
      .flatMap((page) => (page.done ? [] : page.value))
      .map((entry) => dec.decode(entry.name))
    expect(names).toEqual(["a", "b", "c"])
    await root.close()
  } finally {
    await host.close()
  }
})

const READ_OPEN = { access: "read" } as const

/** Names that are not UTF-8: 0xff 0xfe, the invalid pair C3 28, and both between ASCII bytes. */
const NON_UTF8_NAMES = [
  new Uint8Array([0xff, 0xfe]),
  new Uint8Array([0xc3, 0x28]),
  new Uint8Array([0x6e, 0xff, 0xfe, 0xc3, 0x28, 0x78]),
]

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex")

hostTest("names that are not UTF-8 list and look up as their exact bytes", async (path) => {
  for (const [index, name] of NON_UTF8_NAMES.entries()) {
    writeFileSync(Buffer.concat([Buffer.from(`${path}/`), name]), `${index}`)
  }
  const driver = await HostDirectoryDriver.open(path)
  try {
    const page = await driver.readDirectory(
      ROOT_CALLER,
      driver.rootInode,
      {},
      Number.MAX_SAFE_INTEGER,
    )
    expect(page.entries.map((entry) => hex(entry.name)).toSorted()).toEqual(
      NON_UTF8_NAMES.map(hex).toSorted(),
    )
    for (const [index, name] of NON_UTF8_NAMES.entries()) {
      const found = await driver.lookup(ROOT_CALLER, driver.rootInode, name)
      expect(found?.inode.kind).toBe("file")
      const into = new Uint8Array(1)
      expect(await driver.readRange(ROOT_CALLER, found!.inode.ino, 0n, into)).toBe(1)
      expect(dec.decode(into)).toBe(`${index}`)
    }
  } finally {
    await driver.release()
  }
})
