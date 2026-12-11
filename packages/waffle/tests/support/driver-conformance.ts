import { describe, expect, test } from "bun:test"
import {
  Errno,
  MAX_FILE_SIZE,
  NAME_MAX,
  PATH_MAX,
  VfsEngine,
  VfsErrnoError,
  type CallerContext,
  type ErrnoCode,
  type FilesystemDriver,
  type WatchBatch,
} from "../../vfs/index.js"

/** A storage driver under test. `open` builds a fresh, empty driver for one engine. */
export interface ConformanceDriver {
  readonly name: string
  open(engine: VfsEngine): Promise<FilesystemDriver>
}

type Root = Awaited<ReturnType<VfsEngine["openRoot"]>>

const enc = new TextEncoder()
const dec = new TextDecoder()

/** Rounds and concurrent readers in the rename-over races. */
const RACE_ROUNDS = 40
const RACE_READERS = 4
const HANG_CAP_MS = 60_000
/** Hard links a test file has after one `link`. */
const TWO_LINKS = 2n
/** A write offset well past any page the driver holds: 1 GiB. */
const SPARSE_OFFSET = 1024n * 1024n * 1024n
const PAGE_BYTES = 4096n

export async function expectErrno(promise: Promise<unknown>, expected: ErrnoCode): Promise<void> {
  try {
    await promise
    throw new Error(`Expected VfsErrnoError(${expected}), but operation succeeded`)
  } catch (error) {
    expect(error).toBeInstanceOf(VfsErrnoError)
    expect((error as VfsErrnoError).errno).toBe(expected)
  }
}

async function collectReaddir(
  iterable: AsyncIterable<readonly { readonly name: Uint8Array }[]>,
): Promise<Uint8Array[]> {
  const out: Uint8Array[] = []
  for await (const page of iterable) {
    for (const entry of page) out.push(entry.name)
  }
  return out
}

/** Read `file` from its current offset to EOF. */
export async function readAllBytes(file: {
  read(into: Uint8Array): Promise<number>
}): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  while (true) {
    const buf = new Uint8Array(Number(PAGE_BYTES))
    const n = await file.read(buf)
    if (n === 0) break
    chunks.push(buf.subarray(0, n))
  }
  const merged = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0))
  let pos = 0
  for (const chunk of chunks) {
    merged.set(chunk, pos)
    pos += chunk.byteLength
  }
  return merged
}

async function writeBytes(root: Root, path: string, bytes: Uint8Array): Promise<void> {
  const fd = await root.open(path, { access: "write", create: true, truncate: true })
  await fd.write(bytes)
  await fd.close()
}

async function touch(root: Root, path: string): Promise<void> {
  const fd = await root.open(path, { access: "write", create: true })
  await fd.close()
}

/** Distinct contents of distinct sizes, so a torn or mixed read can never match a valid one. */
function payload(round: number): string {
  const fill = String.fromCharCode(97 + (round % 26))
  return `generation-${round}:`.padEnd(64 + (round % 7) * 1024, fill)
}

function errorLabel(err: unknown): string {
  if (err instanceof VfsErrnoError) return `errno ${err.errno}: ${err.message}`
  return String(err)
}

/** Run readers until `writer` finishes; return every reader failure and the completed reads. */
async function race(
  writer: () => Promise<void>,
  read: () => Promise<readonly string[]>,
): Promise<{ readonly failures: readonly string[]; readonly reads: number }> {
  const failures: string[] = []
  let reads = 0
  let done = false
  const reader = async () => {
    while (!done) {
      try {
        failures.push(...(await read()))
        reads++
      } catch (err) {
        failures.push(errorLabel(err))
      }
    }
  }
  const write = async () => {
    try {
      await writer()
    } finally {
      done = true
    }
  }
  await Promise.all([write(), ...Array.from({ length: RACE_READERS }, reader)])
  return { failures, reads }
}

/** Read `index` by stat, descriptor and readFile; report each read that saw no valid payload. */
async function readIndexOnce(root: Root, valid: ReadonlySet<string>): Promise<readonly string[]> {
  await root.stat("index")
  const fd = await root.open("index", { access: "read" })
  const text = dec.decode(await readAllBytes(fd).finally(() => fd.close()))
  const { bytes } = await root.readFile("index")
  const fdFailure = valid.has(text) ? [] : [`fd read saw ${text.slice(0, 24)}`]
  const fileFailure = valid.has(dec.decode(bytes)) ? [] : ["readFile saw a partial payload"]
  return fdFailure.concat(fileFailure)
}

/**
 * Register the driver contract cases for `driver`. Each case mounts a fresh driver at `/` of its
 * own engine and reaches it only through the engine's public calls.
 */
export function describeDriverConformance(driver: ConformanceDriver): void {
  async function mountUnderTest(): Promise<VfsEngine> {
    const engine = new VfsEngine()
    await engine.mount({ at: "/", driver: await driver.open(engine) })
    return engine
  }

  async function openUnderTest(): Promise<Root> {
    return (await mountUnderTest()).openRoot("/")
  }

  describe(`driver conformance: ${driver.name}`, () => {
    test("raw byte names round-trip; bad names and over-long paths are refused", async () => {
      const root = await openUnderTest()
      const rawName = new Uint8Array([0xff, 0xfe, 0x80, 0x61])
      const file = await root.open(rawName, { access: "write", create: true, exclusive: true })
      await file.write(enc.encode("raw-bytes"))
      await file.close()

      expect((await root.stat(rawName)).size).toBe(9n)
      const names = await collectReaddir(root.readdir("/"))
      expect(names.some((n) => n.byteLength === 4 && n[0] === 0xff && n[1] === 0xfe)).toBe(true)

      await expectErrno(root.stat("bad-\uD800-name"), Errno.EINVAL)
      await expectErrno(root.stat("bad-\uDC00-name"), Errno.EINVAL)
      await expectErrno(root.stat(new Uint8Array([0x61, 0x00, 0x62])), Errno.EINVAL)
      await expectErrno(root.stat("a".repeat(NAME_MAX + 1)), Errno.ENAMETOOLONG)
      await expectErrno(root.stat("a/".repeat(PATH_MAX)), Errno.ENAMETOOLONG)
      await root.close()
    })

    test("hard links, unlinked open files, sparse files, truncate and revisions", async () => {
      const root = await openUnderTest()
      const f1 = await root.open("a.txt", { access: "readwrite", create: true, exclusive: true })
      await f1.write(enc.encode("hello"))
      await root.link("a.txt", "b.txt")

      const stA = await root.stat("a.txt")
      const stB = await root.stat("b.txt")
      expect(stA.ino).toBe(stB.ino)
      expect(stA.nlink).toBe(TWO_LINKS)
      expect(stA.version.file).toBe(stB.version.file)
      expect(stA.version.entry).not.toBe(stB.version.entry)

      await root.mkdir("dir")
      await expectErrno(root.link("dir", "dir-link"), Errno.EPERM)

      // A revision captured before a write keeps the bytes it captured.
      const rev = await root.openRevision("a.txt")
      await f1.write(enc.encode(" world"))

      // Unlinking every name while the file is open keeps its contents, with no links.
      expect(await root.unlink("a.txt")).toBe(true)
      expect(await root.unlink("b.txt")).toBe(true)
      const orphanStat = await f1.stat()
      expect(orphanStat.nlink).toBe(0n)
      expect(orphanStat.size).toBe(11n)
      await f1.seek(0n, "start")
      expect(dec.decode(await readAllBytes(f1))).toBe("hello world")

      const revBuf = new Uint8Array(16)
      const revRead = await rev.read(revBuf, 0n)
      expect(dec.decode(revBuf.subarray(0, revRead))).toBe("hello")
      await rev.close()

      // A write far past EOF leaves a hole that reads as zeroes.
      const sparse = await root.open("sparse.bin", {
        access: "readwrite",
        create: true,
        exclusive: true,
      })
      await sparse.write(enc.encode("Z"), { offset: SPARSE_OFFSET })
      expect((await sparse.stat()).size).toBe(SPARSE_OFFSET + 1n)
      const hole = new Uint8Array(8)
      await sparse.read(hole, { offset: PAGE_BYTES })
      expect(Array.from(hole)).toEqual([0, 0, 0, 0, 0, 0, 0, 0])
      const tail = new Uint8Array(1)
      await sparse.read(tail, { offset: SPARSE_OFFSET })
      expect(tail[0]).toBe("Z".charCodeAt(0))

      await sparse.truncate(4n)
      expect((await sparse.stat()).size).toBe(4n)
      await sparse.close()
      await f1.close()
      await root.close()
    })

    test("duplicates share an offset; positioned I/O keeps it; appends are atomic", async () => {
      const root = await openUnderTest()
      const f1 = await root.open("log.txt", { access: "readwrite", create: true, append: true })
      const f2 = await f1.duplicate()
      await f1.write(enc.encode("one\n"))
      await f2.write(enc.encode("two\n"))
      await f1.write(enc.encode("ONE"), { offset: 0n })
      expect(await f2.seek(0n, "current")).toBe(8n)
      await f1.seek(0n, "start")
      const part1 = new Uint8Array(4)
      const part2 = new Uint8Array(4)
      expect(await f1.read(part1)).toBe(4)
      expect(await f2.read(part2)).toBe(4)
      expect(dec.decode(part1)).toBe("ONE\n")
      expect(dec.decode(part2)).toBe("two\n")
      const peek = new Uint8Array(3)
      await f1.read(peek, { offset: 0n })
      expect(dec.decode(peek)).toBe("ONE")
      expect(await f2.seek(0n, "current")).toBe(8n)
      await f1.close()
      await f2.close()

      // Concurrent I/O through duplicates serializes on the shared offset.
      const dupA = await root.open("conc.txt", { access: "readwrite", create: true })
      const dupB = await dupA.duplicate()
      await Promise.all([dupA.write(enc.encode("A")), dupB.write(enc.encode("B"))])
      await dupA.seek(0n, "start")
      const r1 = new Uint8Array(1)
      const r2 = new Uint8Array(1)
      await Promise.all([dupA.read(r1), dupB.read(r2)])
      expect([dec.decode(r1), dec.decode(r2)].sort()).toEqual(["A", "B"])
      expect((await dupA.stat()).size).toBe(2n)
      await dupA.close()
      await dupB.close()
      await root.close()
    })

    test("rename: no-replace, exchange and the ancestry check", async () => {
      const root = await openUnderTest()
      await writeBytes(root, "a", enc.encode("A"))
      await writeBytes(root, "b", enc.encode("B"))

      await expectErrno(root.rename("a", "b", { noReplace: true }), Errno.EEXIST)
      await root.rename("a", "b", { exchange: true })
      expect(dec.decode((await root.readFile("a")).bytes)).toBe("B")
      expect(dec.decode((await root.readFile("b")).bytes)).toBe("A")

      await root.mkdir("p/c", { recursive: true })
      await expectErrno(root.rename("p", "p/c/p"), Errno.EINVAL)

      // Exchange refuses a trailing slash on a regular file.
      await root.mkdir("realdir")
      await touch(root, "plain.txt")
      await expectErrno(root.rename("realdir", "plain.txt/", { exchange: true }), Errno.ENOTDIR)
      await root.close()
    })

    test("umask, sticky and setgid directories, mode 000 and setuid stripping", async () => {
      const engine = await mountUnderTest()
      const alice: CallerContext = { contextKey: 10, uid: 1000, gid: 1000, umask: 0o027 }
      const bob: CallerContext = { contextKey: 11, uid: 2000, gid: 2000, umask: 0o022 }
      const adminRoot = await engine.openRoot("/")
      await adminRoot.mkdir("sticky", { mode: 0o1777 })
      await adminRoot.chmod("sticky", 0o1777)
      await adminRoot.mkdir("setgid", { mode: 0o2777 })
      await adminRoot.chmod("setgid", 0o2777)
      const aliceRoot = await engine.openRoot("/", {}, alice)
      const bobRoot = await engine.openRoot("/", {}, bob)

      const af = await aliceRoot.open("sticky/owned.txt", {
        access: "write",
        create: true,
        mode: 0o666,
      })
      await af.write(enc.encode("secret"))
      await af.close()
      expect((await adminRoot.stat("sticky/owned.txt")).mode).toBe(0o640)

      await expectErrno(bobRoot.unlink("sticky/owned.txt"), Errno.EPERM)
      await expectErrno(bobRoot.open("sticky/owned.txt", { access: "read" }), Errno.EACCES)
      expect(await aliceRoot.unlink("sticky/owned.txt")).toBe(true)

      await aliceRoot.mkdir("setgid/sub", { mode: 0o777 })
      const subStat = await adminRoot.stat("setgid/sub")
      expect(subStat.gid).toBe(0)
      expect(subStat.mode & 0o2000).toBe(0o2000)

      // Creating a file with mode 000 succeeds; reopening it checks the mode.
      const zeroFd = await aliceRoot.open("sticky/mode000.txt", {
        access: "write",
        create: true,
        mode: 0o000,
      })
      expect(await zeroFd.write(enc.encode("created"))).toBe(7)
      await zeroFd.close()
      expect((await adminRoot.stat("sticky/mode000.txt")).mode).toBe(0o000)
      await expectErrno(aliceRoot.open("sticky/mode000.txt", { access: "write" }), Errno.EACCES)
      await aliceRoot.unlink("sticky/mode000.txt")

      await aliceRoot.symlink("sub", "setgid/sym")
      expect((await adminRoot.stat("setgid/sym", { follow: false })).gid).toBe(0)
      await touch(aliceRoot, "sticky/suid.txt")
      await aliceRoot.chmod("sticky/suid.txt", 0o6755)
      expect((await adminRoot.stat("sticky/suid.txt")).mode & 0o4000).toBe(0)
      await aliceRoot.unlink("sticky/suid.txt")

      await bobRoot.close()
      await aliceRoot.close()
      await adminRoot.close()
    })

    test("advisory locks: flock, POSIX record with EDEADLK and close-any, OFD record", async () => {
      const engine = await mountUnderTest()
      const p1: CallerContext = { contextKey: 101, uid: 0, gid: 0, umask: 0o022 }
      const p2: CallerContext = { contextKey: 202, uid: 0, gid: 0, umask: 0o022 }
      const r1 = await engine.openRoot("/", {}, p1)
      const r2 = await engine.openRoot("/", {}, p2)
      const f1a = await r1.open("lock.dat", { access: "readwrite", create: true })
      const f1b = await r1.open("lock.dat", { access: "readwrite" })
      const f2 = await r2.open("lock.dat", { access: "readwrite" })

      await f1a.lock({ style: "flock", type: "exclusive" })
      await expectErrno(f1b.lock({ style: "flock", type: "shared" }), Errno.EAGAIN)
      await f2.lock({ style: "posix", type: "exclusive", start: 0n, length: 10n })
      await f1a.lock({ style: "flock", type: "unlock" })

      // An engine handle's context runs for no task, so the conflict reports no pid.
      const conflict = await f1a.getLock({ style: "posix", type: "shared", start: 5n, length: 10n })
      expect(conflict).toEqual({ type: "exclusive", pid: 0, start: 0n, length: 10n })

      await f1a.lock({ style: "posix", type: "exclusive", start: 100n, length: 10n })
      const ac = new AbortController()
      const p1Wait = f1a.lock({
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 10n,
        wait: true,
        signal: ac.signal,
      })
      await expectErrno(
        f2.lock({ style: "posix", type: "exclusive", start: 100n, length: 10n, wait: true }),
        Errno.EDEADLK,
      )
      ac.abort()
      await expectErrno(p1Wait, Errno.EINTR)

      // Closing any descriptor of a process for the inode drops that process's POSIX locks.
      await f1b.close()
      expect(
        await f2.getLock({ style: "posix", type: "exclusive", start: 100n, length: 10n }),
      ).toBeUndefined()

      // OFD locks last until the description's final reference closes.
      const ofd1 = await r1.open("ofd.dat", { access: "readwrite", create: true })
      const ofd1Dup = await ofd1.duplicate()
      const ofd2 = await r1.open("ofd.dat", { access: "readwrite" })
      await ofd1.lock({ style: "ofd", type: "exclusive", start: 0n, length: 64n })
      await ofd1.close()
      await expectErrno(
        ofd2.lock({ style: "ofd", type: "exclusive", start: 0n, length: 64n }),
        Errno.EAGAIN,
      )
      await ofd1Dup.close()
      await ofd2.lock({ style: "ofd", type: "exclusive", start: 0n, length: 64n })

      await ofd2.close()
      await f1a.close()
      await f2.close()
      await r1.close()
      await r2.close()
    })

    test("rooted handles: entry and inode binding, symlink policies, symlink CAS", async () => {
      const engine = await mountUnderTest()
      const root = await engine.openRoot("/")
      await root.mkdir("a/b", { recursive: true })
      await writeBytes(root, "a/b/file.txt", enc.encode("inside"))
      await writeBytes(root, "outside.txt", enc.encode("secret"))
      await root.symlink("/outside.txt", "a/b/abs-link")
      await root.symlink("../../outside.txt", "a/b/rel-escape")
      await root.symlink("loop-b", "a/b/loop-a")
      await root.symlink("loop-a", "a/b/loop-b")

      const entryCap = await engine.openRoot("/a/b", {
        binding: "entry",
        absoluteSymlinks: "in-root",
      })
      const rejectCap = await engine.openRoot("/a/b", {
        binding: "inode",
        absoluteSymlinks: "reject",
      })
      await expectErrno(entryCap.stat("rel-escape"), Errno.ENOENT)
      await expectErrno(entryCap.stat("abs-link"), Errno.ENOENT)
      await expectErrno(rejectCap.stat("abs-link"), Errno.EACCES)
      await expectErrno(entryCap.stat("loop-a"), Errno.ELOOP)
      expect(dec.decode((await entryCap.readFile("file.txt")).bytes)).toBe("inside")

      await root.rename("a", "a-moved")
      await expectErrno(entryCap.stat("file.txt"), Errno.ESTALE)
      expect(dec.decode((await rejectCap.readFile("file.txt")).bytes)).toBe("inside")

      const linkBefore = await rejectCap.stat("abs-link", { follow: false })
      const linkAfter = await rejectCap.replaceSymlink("abs-link", "file.txt", {
        ifVersion: linkBefore.version,
      })
      expect(linkAfter.entry).not.toBe(linkBefore.version.entry)
      expect(dec.decode(await rejectCap.readlink("abs-link"))).toBe("file.txt")
      await expectErrno(
        rejectCap.replaceSymlink("abs-link", "other", { ifVersion: linkBefore.version }),
        Errno.ESTALE,
      )

      // An entry-bound open with truncate queued behind a rename of its root fails, and the
      // file keeps its bytes.
      await root.mkdir("e1")
      await writeBytes(root, "e1/keep.txt", enc.encode("precious"))
      const eCap = await engine.openRoot("/e1", { binding: "entry" })
      const [renRes, truncRes] = await Promise.allSettled([
        root.rename("e1", "e1-moved"),
        eCap.open("keep.txt", { access: "write", truncate: true }),
      ])
      expect(renRes.status).toBe("fulfilled")
      expect(truncRes.status).toBe("rejected")
      if (truncRes.status === "rejected")
        expect((truncRes.reason as VfsErrnoError).errno).toBe(Errno.ESTALE)
      expect(dec.decode((await root.readFile("e1-moved/keep.txt")).bytes)).toBe("precious")
      // An expired entry-bound handle refuses new watches.
      expect(() => eCap.watch()).toThrow(VfsErrnoError)

      // An inode-bound handle on a removed directory cannot create in it.
      await root.mkdir("orphan-dir")
      const inodeDir = await engine.openRoot("/orphan-dir", { binding: "inode" })
      await root.rmdir("orphan-dir")
      await expectErrno(inodeDir.open("leak.txt", { access: "write", create: true }), Errno.ENOENT)

      await inodeDir.close()
      await eCap.close()
      await entryCap.close()
      await rejectCap.close()
      await root.close()
    })

    test("a recursive watch reports every hard link of a write and a rename as one pair", async () => {
      const root = await openUnderTest()
      await root.mkdir("sub", { recursive: true })
      const ac = new AbortController()
      const iter = root.watch({ recursive: true, signal: ac.signal })[Symbol.asyncIterator]()

      const f = await root.open("sub/orig.txt", { access: "readwrite", create: true })
      await root.link("sub/orig.txt", "alias.txt")
      await f.write(enc.encode("abc"))
      await root.rename("sub/orig.txt", "sub/moved.txt")
      await f.close()

      const batches: WatchBatch[] = []
      for (let i = 0; i < 4; i++) {
        const next = await iter.next()
        if (next.done) break
        batches.push(next.value)
      }
      ac.abort()

      // Batches: create, link, the write under both names, the rename.
      const modBatch = batches[2]
      expect(modBatch?.kind).toBe("changes")
      if (modBatch?.kind === "changes") {
        const paths = modBatch.changes.map((c) => dec.decode(c.path)).sort()
        expect(paths).toEqual(["alias.txt", "sub/orig.txt"])
      }
      const renBatch = batches[3]
      expect(renBatch?.kind).toBe("changes")
      if (renBatch?.kind === "changes") {
        expect(renBatch.changes[0]?.kind).toBe("rename")
        expect(dec.decode(renBatch.changes[0]!.from!)).toBe("sub/orig.txt")
        expect(dec.decode(renBatch.changes[0]!.path)).toBe("sub/moved.txt")
      }
      await root.close()
    })

    test("conditional mutations and path rules", async () => {
      const engine = await mountUnderTest()
      const root = await engine.openRoot("/")

      // Concurrent non-exclusive creates of one absent name both open the same file.
      const [o1, o2] = await Promise.all([
        root.open("race.txt", { access: "readwrite", create: true }),
        root.open("race.txt", { access: "readwrite", create: true }),
      ])
      expect(o1.inode).toBe(o2.inode)
      await o1.close()
      await o2.close()

      const beforeWrite = await root.stat("race.txt")
      await writeBytes(root, "race.txt", enc.encode("mutated"))
      await expectErrno(root.unlink("race.txt", { ifVersion: beforeWrite.version }), Errno.ESTALE)

      // replaceSymlink never replaces a directory, so it never discards children.
      await root.mkdir("keepdir")
      await writeBytes(root, "keepdir/child.txt", enc.encode("safe"))
      await expectErrno(root.replaceSymlink("keepdir", "elsewhere"), Errno.EISDIR)
      expect(dec.decode((await root.readFile("keepdir/child.txt")).bytes)).toBe("safe")

      await expectErrno(root.unlink("race.txt/"), Errno.ENOTDIR)
      expect((await root.stat("race.txt")).kind).toBe("file")

      await root.symlink("race.txt", "sym-to-race")
      await expectErrno(root.open("sym-to-race", { access: "write" }), Errno.ELOOP)
      const followed = await root.open("sym-to-race", { access: "read", noFollow: false })
      expect(dec.decode(await readAllBytes(followed))).toBe("mutated")
      await followed.close()

      // A non-exclusive create through a dangling symlink creates its target.
      await root.symlink("dangling-target.txt", "dangling")
      const createdViaLink = await engine.openPath("/dangling", { access: "write", create: true })
      await createdViaLink.write(enc.encode("via-dangling"))
      await createdViaLink.close()
      expect(dec.decode((await root.readFile("dangling-target.txt")).bytes)).toBe("via-dangling")

      // A conditional unlink through a symlinked directory checks the entry it names.
      await root.mkdir("realdir")
      await writeBytes(root, "realdir/item.txt", enc.encode("hi"))
      await root.symlink("realdir", "aliasdir")
      const viaAlias = await root.stat("aliasdir/item.txt", { follow: false })
      expect(await root.unlink("aliasdir/item.txt", { ifVersion: viaAlias.version })).toBe(true)

      await root.mkdir("dir")
      await expectErrno(root.open("dir", { access: "read", create: true }), Errno.EISDIR)
      await expectErrno(engine.openPath("/dir", { access: "read", create: true }), Errno.EISDIR)
      await root.close()
    })

    test("directory listings page in key order across an insert", async () => {
      const root = await openUnderTest()
      await root.mkdir("paged")
      for (const name of ["b", "c"]) await touch(root, `paged/${name}`)
      const dirIter = root.readdir("paged", { pageEntries: 1 })[Symbol.asyncIterator]()
      const p1 = await dirIter.next()
      expect(!p1.done && p1.value.map((e) => dec.decode(e.name))).toEqual(["b"])
      await touch(root, "paged/a")
      const p2 = await dirIter.next()
      expect(!p2.done && p2.value.map((e) => dec.decode(e.name))).toEqual(["c"])
      expect((await dirIter.next()).done).toBe(true)
      await root.close()
    })

    test("size bounds and grow-only truncate", async () => {
      const root = await openUnderTest()
      const boundFd = await root.open("bounds.bin", { access: "readwrite", create: true })
      await expectErrno(boundFd.write(enc.encode("x"), { offset: MAX_FILE_SIZE + 1n }), Errno.EFBIG)
      await expectErrno(boundFd.truncate(MAX_FILE_SIZE + 1n), Errno.EFBIG)
      await boundFd.close()
      await expectErrno(root.readFile("bounds.bin", { maxBytes: -1 }), Errno.EINVAL)

      const rw = await root.open("data", { access: "readwrite", create: true, mode: 0o644 })
      await rw.write(enc.encode("abcdef"))
      const before = await rw.stat()
      // Below EOF, a writable description neither shrinks the file nor changes its version.
      await rw.truncate(2n, { growOnly: true })
      expect(await rw.stat()).toEqual(before)
      const ro = await root.open("data", { access: "read" })
      await expectErrno(ro.truncate(1n, { growOnly: true }), Errno.EINVAL)
      await ro.close()
      await expectErrno(rw.truncate(-1n, { growOnly: true }), Errno.EINVAL)
      await rw.truncate(8n, { growOnly: true })
      expect(dec.decode((await root.readFile("data")).bytes)).toBe("abcdef\0\0")
      await rw.close()
      await root.close()
    })

    test(
      "a rename over a file shows concurrent lookups, opens and reads the old or the new file",
      async () => {
        const root = await openUnderTest()
        await writeBytes(root, "index", enc.encode(payload(0)))
        const valid = new Set([payload(0)])
        const { failures, reads } = await race(
          async () => {
            for (let round = 1; round <= RACE_ROUNDS; round++) {
              valid.add(payload(round))
              await writeBytes(root, "index.lock", enc.encode(payload(round)))
              await root.rename("index.lock", "index")
            }
          },
          () => readIndexOnce(root, valid),
        )
        expect(failures).toEqual([])
        expect(reads).toBeGreaterThan(0)
        expect(dec.decode((await root.readFile("index")).bytes)).toBe(payload(RACE_ROUNDS))
        await expectErrno(root.stat("index.lock"), Errno.ENOENT)
      },
      HANG_CAP_MS,
    )

    test(
      "a replaced symlink shows concurrent readlink the old or the new target",
      async () => {
        const root = await openUnderTest()
        await root.symlink("target-0", "link")
        const valid = new Set(["target-0"])
        const { failures, reads } = await race(
          async () => {
            for (let round = 1; round <= RACE_ROUNDS; round++) {
              valid.add(`target-${round}`)
              await root.replaceSymlink("link", `target-${round}`)
            }
          },
          async () => {
            const target = dec.decode(await root.readlink("link"))
            return valid.has(target) ? [] : [`readlink saw ${target}`]
          },
        )
        expect(failures).toEqual([])
        expect(reads).toBeGreaterThan(0)
        expect(dec.decode(await root.readlink("link"))).toBe(`target-${RACE_ROUNDS}`)
      },
      HANG_CAP_MS,
    )
  })
}
