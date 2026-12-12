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

/** A fresh, empty driver and the cleanup of anything it needs outside the engine. */
interface DriverUnderTest {
  readonly driver: FilesystemDriver
  /** Runs after the driver's mount is detached, whether the case passed or failed. */
  readonly dispose?: () => Promise<void>
}

/** What a captured revision guarantees once its file changes. */
export const RevisionModel = {
  /** The revision keeps the bytes it captured. */
  FROZEN: "frozen",
  /** A read through the revision fails with `ESTALE`. */
  VALIDATED: "validated",
} as const
export type RevisionModel = (typeof RevisionModel)[keyof typeof RevisionModel]

/**
 * Where a driver's behaviour legitimately differs from tmpfs. Each field changes what a case
 * expects; only `writable: false` skips cases, the write cases, and the runner shows them skipped.
 */
interface DriverCapabilities {
  readonly revisions: RevisionModel
  /**
   * `false` for a driver that refuses every mutation. The write cases are skipped, the read
   * cases find their tree already in the driver's backing store, and a case checks that every
   * mutation fails `EROFS`.
   */
  readonly writable: boolean
  /**
   * `false` for a driver that cannot swap two entries atomically: `RENAME_EXCHANGE` fails
   * `EINVAL` and leaves both entries as they were.
   */
  readonly renameExchange: boolean
}

const DEFAULT_CAPABILITIES: DriverCapabilities = {
  revisions: RevisionModel.FROZEN,
  writable: true,
  renameExchange: true,
}

/** One entry of a read case's tree. Paths are relative, and a parent comes before its children. */
export type SeedEntry =
  | { readonly kind: "directory"; readonly path: Uint8Array }
  | { readonly kind: "file"; readonly path: Uint8Array; readonly bytes: Uint8Array }
  | { readonly kind: "symlink"; readonly path: Uint8Array; readonly target: Uint8Array }

/** A storage driver under test. `open` builds a fresh driver for one engine. */
export interface ConformanceDriver {
  readonly name: string
  /** Defaults to tmpfs's behaviour, `DEFAULT_CAPABILITIES`. */
  readonly capabilities?: Partial<DriverCapabilities>
  /**
   * A driver that is not writable builds `tree` in its backing store before it opens; the suite
   * creates the tree of a writable one through the VFS once it is mounted.
   */
  open(engine: VfsEngine, tree: readonly SeedEntry[]): Promise<DriverUnderTest>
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

/** Check what a revision captured before a write reads now, under the driver's revision model. */
async function expectRevisionKept(
  rev: { read(into: Uint8Array, offset: bigint): Promise<number>; close(): Promise<void> },
  captured: string,
  model: RevisionModel,
): Promise<void> {
  const buf = new Uint8Array(captured.length + 1)
  try {
    if (model === RevisionModel.VALIDATED) {
      await expectErrno(rev.read(buf, 0n), Errno.ESTALE)
      return
    }
    const n = await rev.read(buf, 0n)
    expect(dec.decode(buf.subarray(0, n))).toBe(captured)
  } finally {
    await rev.close()
  }
}

async function writeBytes(root: Root, path: string | Uint8Array, bytes: Uint8Array): Promise<void> {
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
  let read: Uint8Array
  try {
    read = await readAllBytes(fd)
  } finally {
    await fd.close()
  }
  const text = dec.decode(read)
  const { bytes } = await root.readFile("index")
  const fdFailure = valid.has(text) ? [] : [`fd read saw ${text.slice(0, 24)}`]
  const fileFailure = valid.has(dec.decode(bytes)) ? [] : ["readFile saw a partial payload"]
  return fdFailure.concat(fileFailure)
}

/**
 * Register the driver contract cases for `driver`. Each case mounts a fresh driver at `/` of its
 * own engine and reaches it only through the engine's public calls.
 */
const RAW_NAME = new Uint8Array([0xff, 0xfe, 0x80, 0x61])
/** Three pages and a tail, each byte set from its offset, so a misplaced read cannot match. */
const BIG_BYTES = Uint8Array.from(
  { length: 3 * Number(PAGE_BYTES) + 17 },
  (_, index) => (index * 7 + (index >> 12)) & 0xff,
)
const READ_TREE: readonly SeedEntry[] = [
  { kind: "directory", path: enc.encode("docs") },
  { kind: "file", path: enc.encode("docs/readme.txt"), bytes: enc.encode("hello") },
  { kind: "symlink", path: enc.encode("docs/link"), target: enc.encode("readme.txt") },
  { kind: "directory", path: enc.encode("docs/empty") },
  { kind: "file", path: RAW_NAME, bytes: enc.encode("raw") },
  { kind: "file", path: enc.encode("big.bin"), bytes: BIG_BYTES },
]
const LISTING_NAMES = ["b", "a", "c", "B", "aa", "a.b", "z", "_", "0", "long-name-entry"]
const LISTING_FILES = LISTING_NAMES.map((name): SeedEntry => ({
  kind: "file",
  path: enc.encode(`many/${name}`),
  bytes: enc.encode(name),
}))
const LISTING_TREE: readonly SeedEntry[] = [
  { kind: "directory", path: enc.encode("many") } as SeedEntry,
].concat(LISTING_FILES, [
  { kind: "directory", path: enc.encode("one") },
  { kind: "file", path: enc.encode("one/only"), bytes: new Uint8Array(0) },
])

function bytesMatch(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && a.every((byte, index) => byte === b[index])
}

async function collectEntries(
  iterable: AsyncIterable<readonly { readonly name: Uint8Array; readonly ino: bigint }[]>,
): Promise<{ readonly name: Uint8Array; readonly ino: bigint }[]> {
  const out: { readonly name: Uint8Array; readonly ino: bigint }[] = []
  for await (const page of iterable) out.push(...page)
  return out
}

/** Concurrent first reads of a one-entry listing, `one`, return distinct pages. */
async function expectSerializedFirstReads(root: Root): Promise<void> {
  const pages = root.readdir("one", { pageEntries: 1 })[Symbol.asyncIterator]()
  const [first, second] = await Promise.all([pages.next(), pages.next()])
  expect(!first.done && first.value.map((entry) => dec.decode(entry.name))).toEqual(["only"])
  expect(second.done).toBe(true)
}

/** Exchange `a` and `b`, holding "A" and "B", or see a driver without exchange refuse it. */
async function expectExchange(root: Root, supported: boolean): Promise<void> {
  if (supported) await root.rename("a", "b", { exchange: true })
  else await expectErrno(root.rename("a", "b", { exchange: true }), Errno.EINVAL)
  const [inA, inB] = supported ? ["B", "A"] : ["A", "B"]
  expect(dec.decode((await root.readFile("a")).bytes)).toBe(inA)
  expect(dec.decode((await root.readFile("b")).bytes)).toBe(inB)
}

/** Create `tree` in a writable driver through the VFS. */
async function seedThroughVfs(engine: VfsEngine, tree: readonly SeedEntry[]): Promise<void> {
  if (tree.length === 0) return
  const root = await engine.openRoot("/")
  for (const entry of tree) {
    if (entry.kind === "directory") await root.mkdir(entry.path)
    if (entry.kind === "file") await writeBytes(root, entry.path, entry.bytes)
    if (entry.kind === "symlink") await root.symlink(entry.target, entry.path)
  }
  await root.close()
}

export function describeDriverConformance(driver: ConformanceDriver): void {
  const capabilities = { ...DEFAULT_CAPABILITIES, ...driver.capabilities }
  const teardowns: (() => Promise<void>)[] = []

  async function mountUnderTest(tree: readonly SeedEntry[] = []): Promise<VfsEngine> {
    const engine = new VfsEngine()
    const underTest = await driver.open(engine, tree)
    const mounted = await engine.mount({ at: "/", driver: underTest.driver })
    teardowns.push(async () => {
      try {
        // Detached, the engine releases the driver once a failed case's open handles drain.
        await engine.unmount(mounted.id, { detach: true })
      } finally {
        await underTest.dispose?.()
      }
    })
    if (capabilities.writable) await seedThroughVfs(engine, tree)
    return engine
  }

  /** A case whose mounts are torn down when it ends, passed or failed. */
  function caseTest(
    run: typeof test,
    title: string,
    body: () => Promise<void>,
    timeoutMs?: number,
  ): void {
    run(
      title,
      async () => {
        try {
          await body()
        } finally {
          for (const teardown of teardowns.splice(0)) await teardown()
        }
      },
      timeoutMs,
    )
  }

  /** A case that mutates the tree; skipped, visibly, for a driver that is not writable. */
  function driverTest(title: string, body: () => Promise<void>, timeoutMs?: number): void {
    caseTest(test.skipIf(!capabilities.writable), title, body, timeoutMs)
  }

  /** A case that only reads a tree the driver starts with, run for every driver. */
  function readTest(title: string, body: () => Promise<void>): void {
    caseTest(test, title, body)
  }

  async function openUnderTest(tree?: readonly SeedEntry[]): Promise<Root> {
    return (await mountUnderTest(tree)).openRoot("/")
  }

  describe(`driver conformance: ${driver.name}`, () => {
    readTest("a released driver cannot be mounted again", async () => {
      const engine = new VfsEngine()
      const underTest = await driver.open(engine, [])
      if (underTest.dispose) teardowns.push(underTest.dispose)
      const options = { at: "/", driver: underTest.driver }
      const mounted = await engine.mount(options)
      await engine.unmount(mounted.id)
      await expectErrno(engine.mount(options), Errno.EBUSY)
      expect(engine.listMounts()).toHaveLength(0)
    })

    readTest("a tree reads back through stat, readFile, readlink and raw byte names", async () => {
      const root = await openUnderTest(READ_TREE)
      expect((await root.stat("docs")).kind).toBe("directory")
      expect(dec.decode((await root.readFile("docs/readme.txt")).bytes)).toBe("hello")
      expect(dec.decode((await root.readFile("docs/link")).bytes)).toBe("hello")
      expect(dec.decode(await root.readlink("docs/link"))).toBe("readme.txt")
      expect((await root.stat("docs/link", { follow: false })).kind).toBe("symlink")
      await expectErrno(root.readlink("docs/readme.txt"), Errno.EINVAL)
      expect((await root.stat(RAW_NAME)).size).toBe(3n)
      await expectErrno(root.stat("docs/missing"), Errno.ENOENT)
      await expectErrno(root.stat("docs/readme.txt/below"), Errno.ENOTDIR)

      // A whole read, a positioned read across a page boundary and a read past the end.
      expect(await root.readFile("big.bin")).toMatchObject({ bytes: BIG_BYTES })
      const big = await root.open("big.bin", { access: "read" })
      const span = new Uint8Array(32)
      expect(await big.read(span, { offset: PAGE_BYTES - 7n })).toBe(32)
      expect(span).toEqual(BIG_BYTES.subarray(Number(PAGE_BYTES) - 7, Number(PAGE_BYTES) + 25))
      expect(await big.read(span, { offset: BigInt(BIG_BYTES.byteLength) })).toBe(0)
      expect((await big.stat()).size).toBe(BigInt(BIG_BYTES.byteLength))
      await big.close()

      // A listing names each entry once, with the number stat reports.
      const listed = await collectEntries(root.readdir("docs"))
      expect(listed.map((entry) => dec.decode(entry.name)).toSorted()).toEqual([
        "empty",
        "link",
        "readme.txt",
      ])
      const readme = listed.find((entry) => dec.decode(entry.name) === "readme.txt")
      expect(readme?.ino).toBe((await root.stat("docs/readme.txt")).ino)
      expect(await collectReaddir(root.readdir("docs/empty"))).toEqual([])
      const names = await collectReaddir(root.readdir("/"))
      expect(names.some((name) => bytesMatch(name, RAW_NAME))).toBe(true)
      await root.close()
    })

    readTest(
      "listings page in one order, every entry once, and serialize first reads",
      async () => {
        const root = await openUnderTest(LISTING_TREE)
        const whole = await collectReaddir(root.readdir("many"))
        expect(whole.map((name) => dec.decode(name)).toSorted()).toEqual(LISTING_NAMES.toSorted())
        const paged = await collectReaddir(root.readdir("many", { pageEntries: 3 }))
        expect(paged.map((name) => dec.decode(name))).toEqual(whole.map((name) => dec.decode(name)))

        await expectSerializedFirstReads(root)
        await root.close()
      },
    )

    readTest("a revision reads the bytes it captured", async () => {
      const root = await openUnderTest(READ_TREE)
      const rev = await root.openRevision("big.bin")
      const tail = new Uint8Array(64)
      const offset = BigInt(BIG_BYTES.byteLength - 40)
      expect(await rev.read(tail, offset)).toBe(40)
      expect(tail.subarray(0, 40)).toEqual(BIG_BYTES.subarray(BIG_BYTES.byteLength - 40))
      await rev.close()
      await root.close()
    })

    caseTest(
      test.skipIf(capabilities.writable),
      "a driver that is not writable refuses every mutation with EROFS",
      async () => {
        const root = await openUnderTest(READ_TREE)
        await expectErrno(root.mkdir("new-dir"), Errno.EROFS)
        await expectErrno(root.open("new.txt", { access: "write", create: true }), Errno.EROFS)
        await expectErrno(root.open("docs/readme.txt", { access: "readwrite" }), Errno.EROFS)
        await expectErrno(root.unlink("docs/readme.txt"), Errno.EROFS)
        await expectErrno(root.rmdir("docs/empty"), Errno.EROFS)
        await expectErrno(root.rename("docs/readme.txt", "moved.txt"), Errno.EROFS)
        await expectErrno(root.link("docs/readme.txt", "hard.txt"), Errno.EROFS)
        await expectErrno(root.symlink("readme.txt", "docs/new-link"), Errno.EROFS)
        await expectErrno(root.replaceSymlink("docs/link", "elsewhere"), Errno.EROFS)
        await expectErrno(root.chmod("docs/readme.txt", 0o600), Errno.EROFS)
        await expectErrno(root.setTimes("docs/readme.txt", { mtimeNs: 0n }), Errno.EROFS)
        expect(dec.decode((await root.readFile("docs/readme.txt")).bytes)).toBe("hello")
        await root.close()
      },
    )

    driverTest("raw byte names round-trip; bad names and over-long paths are refused", async () => {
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

    driverTest(
      "hard links, unlinked open files, sparse files, truncate and revisions",
      async () => {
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

        // Directories cannot be hard-linked.
        await root.mkdir("dir")
        await expectErrno(root.link("dir", "dir-link"), Errno.EPERM)

        // A revision captured before a write keeps the bytes it captured, or refuses to read.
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

        await expectRevisionKept(rev, "hello", capabilities.revisions)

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
      },
    )

    driverTest(
      "duplicates share an offset; positioned I/O keeps it; appends are atomic",
      async () => {
        const root = await openUnderTest()
        const f1 = await root.open("log.txt", { access: "readwrite", create: true, append: true })
        const f2 = await f1.duplicate()
        await f1.write(enc.encode("one\n"))
        await f2.write(enc.encode("two\n"))
        // A positioned write or read leaves the shared offset where it was.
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
        expect([dec.decode(r1), dec.decode(r2)].toSorted()).toEqual(["A", "B"])
        expect((await dupA.stat()).size).toBe(2n)
        await dupA.close()
        await dupB.close()
        await root.close()
      },
    )

    driverTest("rename: no-replace, exchange and the ancestry check", async () => {
      const root = await openUnderTest()
      await writeBytes(root, "a", enc.encode("A"))
      await writeBytes(root, "b", enc.encode("B"))

      await expectErrno(root.rename("a", "b", { noReplace: true }), Errno.EEXIST)
      await expectExchange(root, capabilities.renameExchange)

      await root.mkdir("p/c", { recursive: true })
      await expectErrno(root.rename("p", "p/c/p"), Errno.EINVAL)

      // Exchange refuses a trailing slash on a regular file.
      await root.mkdir("realdir")
      await touch(root, "plain.txt")
      await expectErrno(root.rename("realdir", "plain.txt/", { exchange: true }), Errno.ENOTDIR)
      await root.close()
    })

    driverTest("umask, sticky and setgid directories, mode 000 and setuid stripping", async () => {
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
      // umask 0o027 strips the group write and all other bits: 0o666 & ~0o027 = 0o640.
      expect((await adminRoot.stat("sticky/owned.txt")).mode).toBe(0o640)

      // The sticky bit stops Bob removing Alice's file, and 0o640 stops him reading it.
      await expectErrno(bobRoot.unlink("sticky/owned.txt"), Errno.EPERM)
      await expectErrno(bobRoot.open("sticky/owned.txt", { access: "read" }), Errno.EACCES)
      expect(await aliceRoot.unlink("sticky/owned.txt")).toBe(true)

      // A setgid directory passes its group, and the setgid bit, to a new subdirectory. A
      // driver that maps owners shows its own group for both, so compare with the directory's.
      const setgidGid = (await adminRoot.stat("setgid")).gid
      await aliceRoot.mkdir("setgid/sub", { mode: 0o777 })
      const subStat = await adminRoot.stat("setgid/sub")
      expect(subStat.gid).toBe(setgidGid)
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

      // A symlink in a setgid directory takes its group; a non-root chmod drops setuid.
      await aliceRoot.symlink("sub", "setgid/sym")
      expect((await adminRoot.stat("setgid/sym", { follow: false })).gid).toBe(setgidGid)
      await touch(aliceRoot, "sticky/suid.txt")
      await aliceRoot.chmod("sticky/suid.txt", 0o6755)
      expect((await adminRoot.stat("sticky/suid.txt")).mode & 0o4000).toBe(0)
      await aliceRoot.unlink("sticky/suid.txt")

      await bobRoot.close()
      await aliceRoot.close()
      await adminRoot.close()
    })

    driverTest(
      "advisory locks: flock, POSIX record with EDEADLK and close-any, OFD record",
      async () => {
        const engine = await mountUnderTest()
        const p1: CallerContext = { contextKey: 101, uid: 0, gid: 0, umask: 0o022 }
        const p2: CallerContext = { contextKey: 202, uid: 0, gid: 0, umask: 0o022 }
        const r1 = await engine.openRoot("/", {}, p1)
        const r2 = await engine.openRoot("/", {}, p2)
        const f1a = await r1.open("lock.dat", { access: "readwrite", create: true })
        const f1b = await r1.open("lock.dat", { access: "readwrite" })
        const f2 = await r2.open("lock.dat", { access: "readwrite" })

        // flock locks belong to the open file description, so a second open of the same file
        // conflicts even within one process.
        await f1a.lock({ style: "flock", type: "exclusive" })
        await expectErrno(f1b.lock({ style: "flock", type: "shared" }), Errno.EAGAIN)
        // flock and fcntl record locks are separate classes: a POSIX lock still succeeds.
        await f2.lock({ style: "posix", type: "exclusive", start: 0n, length: 10n })
        await f1a.lock({ style: "flock", type: "unlock" })

        // An engine handle's context runs for no task, so the conflict reports no pid.
        const conflict = await f1a.getLock({
          style: "posix",
          type: "shared",
          start: 5n,
          length: 10n,
        })
        expect(conflict).toEqual({ type: "exclusive", pid: 0, start: 0n, length: 10n })

        // Deadlock: P1 holds [100, 110) and P2 holds [0, 10). P1 waits for [0, 10), so P2 waiting
        // for [100, 110) would close the cycle and fails with EDEADLK. Aborting P1's wait then
        // fails it with EINTR.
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
        await ofd1.close() // The duplicate still holds the description.
        await expectErrno(
          ofd2.lock({ style: "ofd", type: "exclusive", start: 0n, length: 64n }),
          Errno.EAGAIN,
        )
        await ofd1Dup.close() // The final reference closes, which unlocks.
        await ofd2.lock({ style: "ofd", type: "exclusive", start: 0n, length: 64n })

        await ofd2.close()
        await f1a.close()
        await f2.close()
        await r1.close()
        await r2.close()
      },
    )

    driverTest(
      "rooted handles: entry and inode binding, symlink policies, symlink CAS",
      async () => {
        const engine = await mountUnderTest()
        const root = await engine.openRoot("/")
        await root.mkdir("a/b", { recursive: true })
        await writeBytes(root, "a/b/file.txt", enc.encode("inside"))
        await writeBytes(root, "outside.txt", enc.encode("secret"))
        // Links out of a/b: an absolute target, a relative one that climbs out, and a loop.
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
        // `..` clamps at the handle's root, so the relative escape names a/b/outside.txt: ENOENT.
        await expectErrno(entryCap.stat("rel-escape"), Errno.ENOENT)
        // "in-root" resolves an absolute target from the handle's root, so again a/b/outside.txt.
        await expectErrno(entryCap.stat("abs-link"), Errno.ENOENT)
        // "reject" refuses any absolute target.
        await expectErrno(rejectCap.stat("abs-link"), Errno.EACCES)
        await expectErrno(entryCap.stat("loop-a"), Errno.ELOOP)
        expect(dec.decode((await entryCap.readFile("file.txt")).bytes)).toBe("inside")

        // Moving an ancestor expires an entry-bound handle; an inode-bound one keeps working.
        await root.rename("a", "a-moved")
        await expectErrno(entryCap.stat("file.txt"), Errno.ESTALE)
        expect(dec.decode((await rejectCap.readFile("file.txt")).bytes)).toBe("inside")

        // replaceSymlink checks the link's own version (lstat) without following it.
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
        await expectErrno(
          inodeDir.open("leak.txt", { access: "write", create: true }),
          Errno.ENOENT,
        )

        await inodeDir.close()
        await eCap.close()
        await entryCap.close()
        await rejectCap.close()
        await root.close()
      },
    )

    driverTest(
      "a recursive watch reports every hard link of a write and a rename as one pair",
      async () => {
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
          const paths = modBatch.changes.map((c) => dec.decode(c.path)).toSorted()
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
      },
    )

    driverTest("conditional mutations and path rules", async () => {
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

      // A conditional unlink compares every version field, so a content change fails it.
      const beforeWrite = await root.stat("race.txt")
      await writeBytes(root, "race.txt", enc.encode("mutated"))
      await expectErrno(root.unlink("race.txt", { ifVersion: beforeWrite.version }), Errno.ESTALE)

      // replaceSymlink never replaces a directory, so it never discards children.
      await root.mkdir("keepdir")
      await writeBytes(root, "keepdir/child.txt", enc.encode("safe"))
      await expectErrno(root.replaceSymlink("keepdir", "elsewhere"), Errno.EISDIR)
      expect(dec.decode((await root.readFile("keepdir/child.txt")).bytes)).toBe("safe")

      // A trailing slash on a regular file fails instead of removing it.
      await expectErrno(root.unlink("race.txt/"), Errno.ENOTDIR)
      expect((await root.stat("race.txt")).kind).toBe("file")

      // A rooted write-open refuses a final symlink by default; `noFollow: false` follows it.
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

    driverTest(
      "directory listings page in key order across an insert and serialize first reads",
      async () => {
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

        await root.mkdir("one")
        await touch(root, "one/only")
        await expectSerializedFirstReads(root)
        await root.close()
      },
    )

    driverTest("size bounds and grow-only truncate", async () => {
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

    driverTest(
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
        await root.close()
      },
      HANG_CAP_MS,
    )

    driverTest(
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
        await root.close()
      },
      HANG_CAP_MS,
    )
  })
}
