import { describe, expect, test } from "bun:test"
import { BLOCK_SIZE, Errno, VfsEngine, VfsErrnoError } from "../vfs/index.js"
import type { CallerContext, ContentRoot } from "../vfs/types.js"
import { DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js"
import type { CowBTree } from "../vfs/diskfs/btree.js"
import { copyBytes, type PhysicalRef } from "../vfs/diskfs/format.js"
import type { PinnedDiskRevision } from "../vfs/diskfs/revision-pins.js"

/** What the tree's two lending APIs hand out, taken from their signatures. */
type LentRaw = NonNullable<Awaited<ReturnType<CowBTree["getRaw"]>>>
type LentEntry = NonNullable<Parameters<Parameters<CowBTree["visitAllNodes"]>[1]>[1]>[number]

const ctx: CallerContext = { contextKey: 1, uid: 0, gid: 0, umask: 0o022 }

/** The driver and tree state these tests observe; none of it is public API. */
interface DriverInternals {
  readonly btree: CowBTree
  readonly revisions: Map<bigint, PinnedDiskRevision>
  readonly roots: { readonly fileBlocks: PhysicalRef }
}

interface CachedNode {
  readonly incarnation: bigint
  readonly node: object
}

function internals(driver: DiskfsDriver): DriverInternals {
  return driver as unknown as DriverInternals
}

function cachedNode(tree: CowBTree, pbn: bigint): CachedNode | undefined {
  return (tree as unknown as { cache: Map<bigint, CachedNode> }).cache.get(pbn)
}

function page(fill: number): Uint8Array {
  return new Uint8Array(BLOCK_SIZE).fill(fill)
}

async function mount() {
  const driver = await DiskfsDriver.open(new FaultingMemoryDisk(), { formatIfEmpty: true })
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver })
  const root = await engine.openRoot("/")
  return { driver, root }
}

type Root = Awaited<ReturnType<typeof mount>>["root"]

async function overwrite(root: Root, name: string, bytes: Uint8Array): Promise<void> {
  const fd = await root.open(name, { access: "write", create: true })
  await fd.write(bytes)
  await fd.close()
}

async function readPinnedPage(driver: DiskfsDriver, revision: ContentRoot): Promise<Uint8Array> {
  const [bytes] = await driver.readPages(revision, 0n, 1)
  return bytes!
}

/** Captures a pin and reads through it, so its tree borrows the live tree's cached nodes. */
async function pinAndRead(driver: DiskfsDriver, ino: bigint) {
  const revision = await driver.captureRevision(ctx, ino)
  const first = await readPinnedPage(driver, revision)
  const pinned = internals(driver).revisions.get(revision.revisionToken)!
  return { revision, first, pinned }
}

describe("diskfs revision pins borrow decoded nodes from the live tree", () => {
  test("a borrowed node is never rewritten in place while pinned, and reuse resumes on release", async () => {
    const { driver, root } = await mount()
    const live = internals(driver)
    await overwrite(root, "f.bin", page(0xa1))
    // A second write in the same epoch reuses the pending leaf in place: no pin exists yet.
    const before = live.roots.fileBlocks.pbn
    await overwrite(root, "f.bin", page(0xa2))
    expect(live.roots.fileBlocks.pbn).toBe(before)

    const { ino } = await root.stat("f.bin")
    const { revision, first, pinned } = await pinAndRead(driver, ino)
    expect(first).toEqual(page(0xa2))
    const leafPbn = pinned.fileBlocksRoot.pbn
    const borrowed = cachedNode(pinned.btree, leafPbn)!
    expect(borrowed.node).toBe(cachedNode(live.btree, leafPbn)!.node)
    const frozenCopy = structuredClone(borrowed.node)

    await overwrite(root, "f.bin", page(0xb0))
    // The guard: while a pin lends nodes, the live tree copies on write instead of reusing the page.
    expect(live.roots.fileBlocks.pbn).not.toBe(leafPbn)
    expect(cachedNode(pinned.btree, leafPbn)!.node).toBe(borrowed.node)
    expect(borrowed.node).toEqual(frozenCopy)
    expect(await readPinnedPage(driver, revision)).toEqual(page(0xa2))
    expect((await root.readFile("f.bin")).bytes).toEqual(page(0xb0))

    driver.releaseRevision(revision)
    expect(live.revisions.size).toBe(0)
    const afterRelease = live.roots.fileBlocks.pbn
    await overwrite(root, "f.bin", page(0xc0))
    expect(live.roots.fileBlocks.pbn).toBe(afterRelease)
    expect((await root.readFile("f.bin")).bytes).toEqual(page(0xc0))
  })

  test("in-place reuse stays barred until the last of several pins releases", async () => {
    const { driver, root } = await mount()
    const live = internals(driver)
    await overwrite(root, "f.bin", page(1))
    const { ino } = await root.stat("f.bin")
    const a = await pinAndRead(driver, ino)
    const b = await pinAndRead(driver, ino)

    driver.releaseRevision(a.revision)
    const withB = live.roots.fileBlocks.pbn
    await overwrite(root, "f.bin", page(2))
    expect(live.roots.fileBlocks.pbn).not.toBe(withB)
    expect(await readPinnedPage(driver, b.revision)).toEqual(page(1))

    driver.releaseRevision(b.revision)
    const released = live.roots.fileBlocks.pbn
    await overwrite(root, "f.bin", page(3))
    expect(live.roots.fileBlocks.pbn).toBe(released)
  })

  test("a released pin cannot be read and leaves no borrow behind", async () => {
    const { driver, root } = await mount()
    await overwrite(root, "f.bin", page(7))
    const { ino } = await root.stat("f.bin")
    const { revision } = await pinAndRead(driver, ino)
    driver.releaseRevision(revision)
    driver.releaseRevision(revision)
    expect(internals(driver).revisions.size).toBe(0)
    await expect(driver.readPages(revision, 0n, 1)).rejects.toMatchObject({ errno: Errno.ESTALE })
  })

  test("teardown drops every pin and its borrowed nodes", async () => {
    const { driver, root } = await mount()
    const live = internals(driver)
    await overwrite(root, "f.bin", page(9))
    const { ino } = await root.stat("f.bin")
    const a = await pinAndRead(driver, ino)
    await pinAndRead(driver, ino)
    expect(live.revisions.size).toBe(2)

    await driver.release()
    expect(live.revisions.size).toBe(0)
    expect(cachedNode(live.btree, a.pinned.fileBlocksRoot.pbn)).toBeUndefined()
    const read = driver.readPages(a.revision, 0n, 1)
    await expect(read).rejects.toBeInstanceOf(VfsErrnoError)
  })

  test("the tree lends cached entry bytes only as read-only bytes", async () => {
    // Type-level: `tsc -p tsconfig.tooling.json` fails if any write or writable alias typechecks.
    const rejectsAliases = (raw: LentRaw, entry: LentEntry): number => {
      // @ts-expect-error getRaw bytes have no index writes
      raw[0] = 1
      // @ts-expect-error getRaw bytes have no mutators
      raw.fill(0)
      // @ts-expect-error getRaw bytes keep their buffer inside the tree
      new DataView(raw.buffer).setUint8(0, 1)
      // @ts-expect-error getRaw bytes have no callbacks that would hand out the backing array
      // oxlint-disable-next-line unicorn/no-array-for-each -- This checks that the type has no forEach.
      raw.forEach((_byte: number, _index: number, array: Uint8Array) => array.fill(0))
      // @ts-expect-error getRaw bytes have no slice; Buffer.slice would alias the cache
      raw.slice()
      // @ts-expect-error visitAllNodes entry bytes have no index writes
      entry.value[0] = 1
      // @ts-expect-error visitAllNodes entry bytes keep their buffer inside the tree
      new DataView(entry.value.buffer).setUint8(0, 1)
      // @ts-expect-error visitAllNodes entry bytes have no callbacks that hand out the backing array
      // oxlint-disable-next-line unicorn/no-array-for-each -- This checks that the type has no forEach.
      entry.key.forEach((_byte: number, _index: number, array: Uint8Array) => array.fill(0))
      return raw[0]! + entry.key.byteLength
    }
    const { driver, root } = await mount()
    await overwrite(root, "f.bin", page(5))
    const live = internals(driver)
    const before: number[][] = []
    await live.btree.visitAllNodes(live.roots.fileBlocks, (_ref, entries) => {
      for (const entry of entries ?? []) {
        before.push(Array.from(copyBytes(entry.value)))
        copyBytes(entry.value).fill(0xff)
      }
    })
    const after: number[][] = []
    await live.btree.visitAllNodes(live.roots.fileBlocks, (_ref, entries) => {
      for (const entry of entries ?? []) after.push(Array.from(copyBytes(entry.value)))
    })
    expect(before.length).toBeGreaterThan(0)
    expect(after).toEqual(before)
    expect(typeof rejectsAliases).toBe("function")
  })

  test("copyBytes owns its result even when the cached bytes are a Node Buffer", () => {
    // Disk adapters may hand blocks back as Buffers, whose slice() is a view, not a copy.
    const cached = Buffer.from([1, 2, 3, 4])
    const copy = copyBytes(cached)
    copy.fill(0xff)
    expect(Array.from(cached)).toEqual([1, 2, 3, 4])
    expect(Object.getPrototypeOf(copy)).toBe(Uint8Array.prototype)
    const range = copyBytes(cached, 1, 3)
    range.fill(0xee)
    expect(Array.from(cached)).toEqual([1, 2, 3, 4])
    expect(range.byteLength).toBe(2)
  })
})
