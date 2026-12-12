import { expect, test } from "bun:test"
import {
  appendFileSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  statSync,
  statfsSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Errno, ROOT_CALLER, type CallerContext } from "../vfs/index.js"
import { MutationKind, type InodeId } from "../vfs/types.js"
import { HostDirectoryDriver } from "../vfs/hostfs/driver.js"
import { linksKeepInodeNumber } from "../vfs/hostfs/fs-types.js"
import type { HostCalls } from "../vfs/hostfs/host-calls.js"
import {
  HOST_MOUNT,
  hostCallsWith,
  mountHost,
  rejectsWith,
  reportingInode,
  type MountedHost,
} from "./support/hostfs-harness.js"
import { makeHostScratch } from "./support/host-tree.js"

const enc = new TextEncoder()
const dec = new TextDecoder()
const LINUX = process.platform === "linux"
const PERMISSION_BITS = 0o7777
const OWNER_READ = 0o400
/** A host process umask that keeps every permission bit off new files. */
const HOST_UMASK_ALL = 0o777
/** Node sets times as seconds in a double: about 0.24 µs today, so compare within a microsecond. */
const SET_TIME_PRECISION_NS = 1000n
/** 2001-09-09T01:46:40.123456789Z, with nanoseconds a double cannot all keep. */
const SET_TIME_NS = 1_000_000_000_123_456_789n
/** More creates than the driver keeps creating handles for. */
const UNOPENED_CREATES = 24
const MAX_PENDING_CREATES = 16
const NO_UMASK: CallerContext = { contextKey: 7, uid: 0, gid: 0, umask: 0 }
/** The names whose handles report the replaced source's inode number in the link swap case. */
const REUSED_NAMES = new Set(["src", "copy"])
/** The `openPath` that opens a looked-up file for data: the lookup's own open comes first. */
const DATA_OPEN_PATH = 2

/** Whether the scratch filesystem moves a file by link and unlink for a no-replace rename. */
const LINKS_FIRST = LINUX && linksKeepInodeNumber(BigInt(statfsSync(tmpdir()).type))

/** A case on a fresh scratch directory, removed when it ends. */
function hostTest(title: string, body: (path: string) => Promise<void>, run = LINUX): void {
  test.skipIf(!run)(title, async () => {
    const scratch = makeHostScratch()
    try {
      await body(scratch.path)
    } finally {
      scratch.remove()
    }
  })
}

/** Run `body` on a guest root at the host mount of `path`. */
async function withGuest(
  path: string,
  body: (root: Rooted, host: MountedHost) => Promise<void>,
  calls?: HostCalls,
): Promise<void> {
  const host = await mountHost(path, calls ? { calls } : {})
  const root = await host.engine.openRoot(HOST_MOUNT, {}, NO_UMASK)
  try {
    await body(root, host)
  } finally {
    await root.close()
    await host.close()
  }
}

type Rooted = Awaited<ReturnType<MountedHost["engine"]["openRoot"]>>

function hostError(code: string): Error {
  return Object.assign(new Error(`injected ${code}`), { code })
}

/** `actual` is within the precision Node sets host times with of `expected`. */
function expectNear(actual: bigint, expected: bigint): void {
  const distance = actual > expected ? actual - expected : expected - actual
  expect(distance).toBeLessThan(SET_TIME_PRECISION_NS)
}

function hostMode(path: string): number {
  return statSync(path).mode & PERMISSION_BITS
}

async function lookupIno(driver: HostDirectoryDriver, name: string): Promise<InodeId> {
  const found = await driver.lookup(ROOT_CALLER, driver.rootInode, enc.encode(name))
  if (!found) throw new Error(`${name} not found`)
  return found.inode.ino
}

/** Host calls that count each rename-family call by its name. */
function countingCalls(counts: Map<string, number>, change: Partial<HostCalls> = {}): HostCalls {
  const bump = (call: string) => counts.set(call, (counts.get(call) ?? 0) + 1)
  return hostCallsWith(({ base }) => ({
    link: (fromDir, fromName, toDir, toName) => {
      bump("link")
      return (change.link ?? base.link)(fromDir, fromName, toDir, toName)
    },
    unlink: (dir, name) => {
      bump("unlink")
      return (change.unlink ?? base.unlink)(dir, name)
    },
    rename: (fromDir, fromName, toDir, toName) => {
      bump("rename")
      return base.rename(fromDir, fromName, toDir, toName)
    },
    lstat: change.lstat ?? base.lstat,
  }))
}

hostTest(
  "a create sets the exact mode, and a mode-000 file is written through its open",
  async (path) => {
    await withGuest(path, async (root, host) => {
      const before = await host.driver.hostDescriptorCount()
      const zero = await root.open("zero.txt", { access: "write", create: true, mode: 0o000 })
      expect(await zero.write(enc.encode("created"))).toBe(7)
      await zero.close()
      expect(hostMode(join(path, "zero.txt"))).toBe(0)
      const open = await root.open("open.txt", { access: "write", create: true, mode: 0o640 })
      await open.close()
      expect(hostMode(join(path, "open.txt"))).toBe(0o640)
      await root.mkdir("wide", { mode: 0o777 })
      expect(hostMode(join(path, "wide"))).toBe(0o777)
      // Every description closed, so the files' handles are closed too.
      expect(await host.driver.hostDescriptorCount()).toBe(before + 1)
    })
    expect(readFileSync(join(path, "open.txt"), "utf8")).toBe("")
  },
)

hostTest(
  "an append create with mode 000 appends under a host umask that drops owner write",
  async (path) => {
    const previous = process.umask(HOST_UMASK_ALL)
    try {
      await withGuest(path, async (root) => {
        const options = { access: "write", create: true, append: true, mode: 0o000 } as const
        const appended = await root.open("log", options)
        expect(await appended.write(enc.encode("one"))).toBe(3)
        await appended.close()
      })
    } finally {
      process.umask(previous)
    }
    expect(hostMode(join(path, "log"))).toBe(0)
    chmodSync(join(path, "log"), OWNER_READ)
    expect(readFileSync(join(path, "log"), "utf8")).toBe("one")
  },
)

hostTest(
  "an append create with mode 000 appends through its create, as Linux does",
  async (path) => {
    await withGuest(path, async (root, host) => {
      const before = await host.driver.hostDescriptorCount()
      const options = { access: "write", create: true, append: true, mode: 0o000 } as const
      const appended = await root.open("log", options)
      expect(await appended.write(enc.encode("one"))).toBe(3)
      await appended.close()
      expect(hostMode(join(path, "log"))).toBe(0)
      // The create's own append handle closed with its description.
      expect(await host.driver.hostDescriptorCount()).toBe(before)
    })
    chmodSync(join(path, "log"), OWNER_READ)
    expect(readFileSync(join(path, "log"), "utf8")).toBe("one")
  },
)

hostTest("setuid and setgid never reach a host file; a directory keeps setgid", async (path) => {
  writeFileSync(join(path, "tool"), "#!/bin/sh\n")
  await withGuest(path, async (root) => {
    await root.chmod("tool", 0o6755)
    const made = await root.open("made", { access: "write", create: true, mode: 0o4755 })
    await made.close()
    // As on Linux, mkdir never sets setgid itself; a chmod of a directory keeps it.
    await root.mkdir("shared", { mode: 0o775 })
    await root.chmod("shared", 0o2775)
  })
  expect(hostMode(join(path, "tool"))).toBe(0o755)
  expect(hostMode(join(path, "made"))).toBe(0o755)
  expect(hostMode(join(path, "shared"))).toBe(0o2775)
})

hostTest("FIFOs and sockets cannot be created on a host mount", async (path) => {
  const driver = await HostDirectoryDriver.open(path)
  try {
    for (const nodeKind of ["fifo", "socket"] as const) {
      const create = driver.apply(ROOT_CALLER, {
        kind: MutationKind.CREATE,
        parent: driver.rootInode,
        name: enc.encode(nodeKind),
        nodeKind,
        mode: 0o644,
        uid: 0,
        gid: 0,
        exclusive: true,
      })
      await rejectsWith(create, Errno.EPERM)
    }
    expect(readdirSync(path)).toEqual([])
  } finally {
    await driver.release()
  }
})

hostTest(
  "set times keep a microsecond, an omitted time stays, a symlink sets its own",
  async (path) => {
    writeFileSync(join(path, "f.txt"), "x")
    symlinkSync("f.txt", join(path, "link"))
    const atimeBefore = statSync(join(path, "f.txt"), { bigint: true }).atimeNs
    const driver = await HostDirectoryDriver.open(path)
    try {
      const file = await lookupIno(driver, "f.txt")
      await driver.apply(ROOT_CALLER, {
        kind: MutationKind.SET_TIMES,
        inode: file,
        mtimeNs: SET_TIME_NS,
      })
      const after = statSync(join(path, "f.txt"), { bigint: true })
      expectNear(after.mtimeNs, SET_TIME_NS)
      // Node sets both times as seconds in a double, so the omitted one is rewritten within it.
      expectNear(after.atimeNs, atimeBefore)

      const link = await lookupIno(driver, "link")
      const chmod = driver.apply(ROOT_CALLER, {
        kind: MutationKind.CHMOD,
        inode: link,
        mode: 0o600,
      })
      await rejectsWith(chmod, Errno.ENOTSUP)
      await driver.apply(ROOT_CALLER, {
        kind: MutationKind.SET_TIMES,
        inode: link,
        mtimeNs: SET_TIME_NS,
        atimeNs: SET_TIME_NS,
      })
      expectNear(lstatSync(join(path, "link"), { bigint: true }).mtimeNs, SET_TIME_NS)
      expectNear(statSync(join(path, "f.txt"), { bigint: true }).atimeNs, atimeBefore)
    } finally {
      await driver.release()
    }
  },
)

hostTest(
  "a no-replace directory rename refuses an absent destination without a host mutation",
  async (path) => {
    mkdirSync(join(path, "source"))
    mkdirSync(join(path, "taken"))
    const counts = new Map<string, number>()
    await withGuest(
      path,
      async (root) => {
        await rejectsWith(root.rename("source", "taken", { noReplace: true }), Errno.EEXIST)
        await rejectsWith(root.rename("source", "missing", { noReplace: true }), Errno.EINVAL)
      },
      countingCalls(counts),
    )
    expect(counts.size).toBe(0)
    expect(readdirSync(path).toSorted()).toEqual(["source", "taken"])
  },
)

hostTest(
  "a no-replace rename of a file links and unlinks, and never replaces",
  async (path) => {
    writeFileSync(join(path, "a"), "A")
    writeFileSync(join(path, "taken"), "T")
    const counts = new Map<string, number>()
    await withGuest(
      path,
      async (root) => {
        await rejectsWith(root.rename("a", "taken", { noReplace: true }), Errno.EEXIST)
        await root.rename("a", "b", { noReplace: true })
      },
      countingCalls(counts),
    )
    expect(readdirSync(path).toSorted()).toEqual(["b", "taken"])
    expect(readFileSync(join(path, "b"), "utf8")).toBe("A")
    expect(readFileSync(join(path, "taken"), "utf8")).toBe("T")
    expect([counts.get("link"), counts.get("unlink"), counts.get("rename")]).toEqual([
      1,
      1,
      undefined,
    ])
  },
  LINKS_FIRST,
)

hostTest(
  "a no-replace rename the host refuses to link fails EINVAL and never renames over",
  async (path) => {
    writeFileSync(join(path, "a"), "A")
    const counts = new Map<string, number>()
    const refuse = async () => {
      throw hostError("EPERM")
    }
    await withGuest(
      path,
      (root) => rejectsWith(root.rename("a", "b", { noReplace: true }), Errno.EINVAL),
      countingCalls(counts, { link: refuse }),
    )
    expect(readdirSync(path)).toEqual(["a"])
    expect([counts.get("link"), counts.get("rename")]).toEqual([1, undefined])
  },
  LINKS_FIRST,
)

hostTest(
  "a no-replace rename whose unlink fails removes the new name again",
  async (path) => {
    writeFileSync(join(path, "a"), "A")
    const calls = hostCallsWith(({ base }) => ({
      unlink: async (dir, name) => {
        if (dec.decode(name) === "a") throw hostError("EACCES")
        return base.unlink(dir, name)
      },
    }))
    await withGuest(
      path,
      (root) => rejectsWith(root.rename("a", "b", { noReplace: true }), Errno.EACCES),
      calls,
    )
    expect(readdirSync(path)).toEqual(["a"])
  },
  LINKS_FIRST,
)

hostTest(
  "a no-replace rename that cannot clean up fails EIO",
  async (path) => {
    writeFileSync(join(path, "a"), "A")
    const calls = hostCallsWith(() => ({
      unlink: async () => {
        throw hostError("EACCES")
      },
    }))
    await withGuest(
      path,
      (root) => rejectsWith(root.rename("a", "b", { noReplace: true }), Errno.EIO),
      calls,
    )
    expect(readdirSync(path).toSorted()).toEqual(["a", "b"])
  },
  LINKS_FIRST,
)

hostTest("a failed stat after a hard link leaves the guest and host in agreement", async (path) => {
  writeFileSync(join(path, "src"), "original")
  let linked = false
  const calls = hostCallsWith(({ base }) => ({
    link: async (fromDir, fromName, toDir, toName) => {
      await base.link(fromDir, fromName, toDir, toName)
      linked = true
    },
    lstat: async (dir, name) => {
      if (linked) throw hostError("EIO")
      return base.lstat(dir, name)
    },
  }))
  await withGuest(path, (root) => root.link("src", "copy"), calls)
  expect(statSync(join(path, "src")).nlink).toBe(2)
  expect(readFileSync(join(path, "copy"), "utf8")).toBe("original")
})

hostTest(
  "a link whose source a host process replaced links what the name holds, as link(2) does",
  async (path) => {
    writeFileSync(join(path, "src"), "original")
    // ext4 gives the impostor the original's inode number; report it so on every filesystem.
    const original = statSync(join(path, "src"), { bigint: true })
    const calls = hostCallsWith((tools) => ({
      ...reportingInode(tools, REUSED_NAMES, original.ino),
      link: async (fromDir, fromName, toDir, toName) => {
        unlinkSync(join(path, "src"))
        writeFileSync(join(path, "src"), "impostor")
        return tools.base.link(fromDir, fromName, toDir, toName)
      },
    }))
    await withGuest(
      path,
      async (root) => {
        await root.stat("src")
        await root.link("src", "copy")
        expect(dec.decode((await root.readFile("copy")).bytes)).toBe("impostor")
      },
      calls,
    )
    expect(readdirSync(path).toSorted()).toEqual(["copy", "src"])
  },
)

hostTest(
  "an open whose file a host rename replaces after the walk opens the new file",
  async (path) => {
    writeFileSync(join(path, "f"), "old")
    writeFileSync(join(path, "g"), "new")
    let opens = 0
    const calls = hostCallsWith(({ base }) => ({
      openPath: async (dir, name) => {
        if (dec.decode(name) === "f" && ++opens === DATA_OPEN_PATH) {
          renameSync(join(path, "g"), join(path, "f"))
        }
        return base.openPath(dir, name)
      },
    }))
    await withGuest(
      path,
      async (root) => {
        const fd = await root.open("f", { access: "read" })
        const bytes = new Uint8Array(8)
        const count = await fd.read(bytes)
        await fd.close()
        expect(dec.decode(bytes.subarray(0, count))).toBe("new")
      },
      calls,
    )
    expect(opens).toBeGreaterThan(DATA_OPEN_PATH)
  },
)

hostTest("a guest append lands after a host append", async (path) => {
  await withGuest(path, async (root) => {
    const log = await root.open("log", { access: "write", create: true, append: true })
    await log.write(enc.encode("guest-1\n"))
    appendFileSync(join(path, "log"), "host\n")
    await log.write(enc.encode("guest-2\n"))
    await log.close()
  })
  expect(readFileSync(join(path, "log"), "utf8")).toBe("guest-1\nhost\nguest-2\n")
})

hostTest("replacing a symlink leaves no other name behind", async (path) => {
  symlinkSync("old", join(path, "link"))
  mkdirSync(join(path, "dir"))
  await withGuest(path, async (root) => {
    await root.replaceSymlink("link", "new")
    await rejectsWith(root.replaceSymlink("dir", "new"), Errno.EISDIR)
  })
  expect(readdirSync(path).toSorted()).toEqual(["dir", "link"])
  expect(readlinkSync(join(path, "link"))).toBe("new")
})

hostTest("creates no description takes keep a bounded number of handles", async (path) => {
  const driver = await HostDirectoryDriver.open(path)
  try {
    const before = await driver.hostDescriptorCount()
    for (let index = 0; index < UNOPENED_CREATES; index++) {
      await driver.apply(ROOT_CALLER, {
        kind: MutationKind.CREATE,
        parent: driver.rootInode,
        name: enc.encode(`f${index}`),
        nodeKind: "file",
        mode: 0o644,
        uid: 0,
        gid: 0,
        exclusive: true,
      })
    }
    expect(await driver.hostDescriptorCount()).toBe(before + MAX_PENDING_CREATES)
  } finally {
    await driver.release()
  }
  expect(readdirSync(path)).toHaveLength(UNOPENED_CREATES)
})
