import { describe, expect, test } from "bun:test"
import {
  BLOCK_SIZE,
  Errno,
  ROOT_CALLER,
  TmpfsDriver,
  VfsEngine,
  VfsErrnoError,
  type ErrnoCode,
} from "../vfs/index.js"
import {
  LANE_PAYLOAD_BYTES,
  LaneSupervisor,
  VfsGuestClient,
  VfsKernelDispatcher,
} from "../vfs/transport/index.js"
import { DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js"
import type { ExtentWriteBatchItem } from "../vfs/diskfs/disk.js"
import { VfsKernelWorkerHost } from "../vfs/worker/kernel-worker.js"

/** A memory disk whose root barrier (`publishRoot`) can be held open while the guest keeps working. */
class HeldBarrierDisk extends FaultingMemoryDisk {
  holding = false
  /** Fail the root write of this numbered `publishRoot` call (1-based), once. */
  failPublishAt = 0
  /** Hold this numbered `publishRoot` call (1-based) until `releaseBarriers`. */
  holdPublishAt = 0
  /** Fail this numbered block batch write (1-based), once. */
  failBatchAt = 0
  publishes = 0
  batches = 0
  /** Holds block batch writes (the pre-barrier data writes of a freeze). */
  holdingWrites = false
  private readonly heldWrites: Array<() => void> = []
  private readonly writeEntered: Array<() => void> = []
  /** Superblock slot reads that happened while a barrier was held. */
  metaReadsWhileHeld = 0
  private readonly held: Array<() => void> = []
  private readonly entered: Array<() => void> = []

  override async publishRoot(
    expectedSequence: bigint,
    slot: 0 | 1,
    bytes: Uint8Array,
    finalBatch?: readonly ExtentWriteBatchItem[],
  ): Promise<void> {
    const publish = ++this.publishes
    if (this.holding || publish === this.holdPublishAt) {
      const gate = new Promise<void>((resolve) => this.held.push(resolve))
      for (const notify of this.entered.splice(0)) notify()
      await gate
    }
    if (publish === this.failPublishAt) this.faults.failMetaWrite = true
    return super.publishRoot(expectedSequence, slot, bytes, finalBatch)
  }

  override async writeBatch(items: readonly ExtentWriteBatchItem[]): Promise<void> {
    const batch = ++this.batches
    if (this.holdingWrites) {
      const gate = new Promise<void>((resolve) => this.heldWrites.push(resolve))
      for (const notify of this.writeEntered.splice(0)) notify()
      await gate
    }
    if (batch === this.failBatchAt) this.faults.shortWriteNext = true
    return super.writeBatch(items)
  }

  writeHeld(): Promise<void> {
    if (this.heldWrites.length > 0) return Promise.resolve()
    return new Promise((resolve) => this.writeEntered.push(resolve))
  }

  releaseWrites(): void {
    this.holdingWrites = false
    for (const release of this.heldWrites.splice(0)) release()
  }

  override async readMeta(slot: 0 | 1, into: Uint8Array): Promise<void> {
    if (this.held.length > 0) this.metaReadsWhileHeld++
    return super.readMeta(slot, into)
  }

  /** Resolves once a barrier is waiting at the hold. */
  barrierHeld(): Promise<void> {
    if (this.held.length > 0) return Promise.resolve()
    return new Promise((resolve) => this.entered.push(resolve))
  }

  releaseBarriers(): void {
    this.holding = false
    for (const release of this.held.splice(0)) release()
  }
}

const enc = new TextEncoder()
const dec = new TextDecoder()

async function mount(disk: FaultingMemoryDisk, formatIfEmpty = true) {
  const driver = await DiskfsDriver.open(disk, { formatIfEmpty })
  const engine = new VfsEngine()
  const mounted = await engine.mount({ at: "/", driver })
  const root = await engine.openRoot("/")
  return { driver, engine, root, mounted }
}

type Root = Awaited<ReturnType<typeof mount>>["root"]

async function writeText(root: Root, name: string, text: string): Promise<void> {
  const fd = await root.open(name, { access: "write", create: true, truncate: true })
  await fd.write(enc.encode(text))
  await fd.close()
}

async function readText(root: Root, name: string): Promise<string | undefined> {
  try {
    return dec.decode((await root.readFile(name)).bytes)
  } catch (err) {
    if (err instanceof VfsErrnoError && err.errno === Errno.ENOENT) return undefined
    throw err
  }
}

/** Tracks whether a promise settled, without awaiting it. */
function track<T>(promise: Promise<T>): {
  readonly settled: () => boolean
  readonly promise: Promise<T>
} {
  let done = false
  const observed = promise.finally(() => {
    done = true
  })
  observed.catch(() => undefined)
  return { settled: () => done, promise }
}

async function errnoOf(promise: Promise<unknown>): Promise<ErrnoCode | undefined> {
  try {
    await promise
    return undefined
  } catch (err) {
    if (err instanceof VfsErrnoError) return err.errno
    throw err
  }
}

/** Lets queued promise turns run without depending on timers. */
async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 50; i++) await Promise.resolve()
}

describe("diskfs pipelined sync: root barriers run off the mutation path", () => {
  test("mutations and reads complete while a sync barrier is held; the sync waits for it", async () => {
    const disk = new HeldBarrierDisk()
    const { driver, root } = await mount(disk)
    await writeText(root, "a.txt", "a1")
    const throughA = driver.currentMutationSeq()

    disk.holding = true
    const sync = track(driver.sync(0n))
    await disk.barrierHeld()

    await writeText(root, "b.txt", "b1")
    await root.mkdir("dir", { mode: 0o755 })
    expect(await readText(root, "a.txt")).toBe("a1")
    expect(await readText(root, "b.txt")).toBe("b1")
    await drainMicrotasks()
    expect(sync.settled()).toBe(false)

    disk.releaseBarriers()
    const receipt = await sync.promise
    expect(receipt.kind).toBe("durable")
    expect(receipt.throughMutation).toBe(throughA)
    expect(driver.currentMutationSeq()).toBeGreaterThan(throughA)
  })

  test("a crash during the barrier recovers the previous root; after it, exactly the frozen prefix", async () => {
    const disk = new HeldBarrierDisk()
    const { driver, root } = await mount(disk)
    await writeText(root, "base.txt", "base")
    await driver.sync(0n)

    await writeText(root, "a.txt", "a1")
    disk.holding = true
    const sync = driver.sync(0n)
    await disk.barrierHeld()
    await writeText(root, "b.txt", "b1")

    const during = await mount(disk.cloneAfterCrash(), false)
    expect(await readText(during.root, "base.txt")).toBe("base")
    expect(await readText(during.root, "a.txt")).toBeUndefined()
    expect(await readText(during.root, "b.txt")).toBeUndefined()

    disk.releaseBarriers()
    await sync
    const after = await mount(disk.cloneAfterCrash(), false)
    expect(await readText(after.root, "a.txt")).toBe("a1")
    expect(await readText(after.root, "b.txt")).toBeUndefined()

    await driver.sync(0n)
    const synced = await mount(disk.cloneAfterCrash(), false)
    expect(await readText(synced.root, "b.txt")).toBe("b1")
  })

  test("overwriting a file whose tree nodes are frozen leaves the frozen root intact", async () => {
    const disk = new HeldBarrierDisk()
    const { driver, root } = await mount(disk)
    const big = (fill: number) => new Uint8Array(6 * BLOCK_SIZE).fill(fill)
    const write = async (fill: number) => {
      const fd = await root.open("x.bin", { access: "write", create: true, truncate: true })
      await fd.write(big(fill))
      await fd.close()
    }
    await write(0x11)
    await driver.sync(0n)

    await write(0x22)
    disk.holding = true
    const sync = driver.sync(0n)
    await disk.barrierHeld()
    await write(0x33)
    await root.rename("x.bin", "y.bin")
    disk.releaseBarriers()
    await sync

    const reopened = await mount(disk.cloneAfterCrash(), false)
    expect((await reopened.root.readFile("x.bin")).bytes).toEqual(big(0x22))
    expect(await errnoOf(reopened.root.stat("y.bin"))).toBe(Errno.ENOENT)
    expect((await root.readFile("y.bin")).bytes).toEqual(big(0x33))
  })

  test("a barrier failure faults the volume and rolls back what ran during it", async () => {
    const disk = new HeldBarrierDisk()
    const { driver, root } = await mount(disk)
    await writeText(root, "a.txt", "a1")
    disk.holding = true
    const sync = driver.sync(0n)
    await disk.barrierHeld()
    await writeText(root, "b.txt", "b1")
    disk.faults.failMetaFlush = true
    disk.releaseBarriers()

    expect(await errnoOf(sync)).toBe(Errno.EIO)
    expect(await errnoOf(writeText(root, "c.txt", "c1"))).toBe(Errno.EIO)
    expect(await errnoOf(driver.sync(0n))).toBe(Errno.EIO)
    expect(await readText(root, "b.txt")).toBeUndefined()
  })

  test("a sync whose epoch rolls back before its barrier rejects instead of reporting success", async () => {
    const disk = new HeldBarrierDisk()
    const { driver, root } = await mount(disk)
    await writeText(root, "a.txt", "a1")
    disk.holding = true
    const first = driver.sync(0n)
    await disk.barrierHeld()

    await writeText(root, "b.txt", "b1")
    const second = driver.sync(0n)
    const third = driver.sync(0n)
    await drainMicrotasks()
    // The next freeze writes epoch B's blocks before its barrier; that write fails.
    disk.faults.shortWriteNext = true
    disk.releaseBarriers()

    await first
    expect(await errnoOf(second)).toBe(Errno.EIO)
    expect(await errnoOf(third)).toBe(Errno.EIO)
    // A pre-barrier failure does not fault the volume.
    expect(await readText(root, "b.txt")).toBeUndefined()
    await writeText(root, "c.txt", "c1")
    await driver.sync(0n)
    const reopened = await mount(disk.cloneAfterCrash(), false)
    expect(await readText(reopened.root, "a.txt")).toBe("a1")
    expect(await readText(reopened.root, "c.txt")).toBe("c1")
  })

  test("syncs during a held barrier publish the newer prefix next, in sequence", async () => {
    const disk = new HeldBarrierDisk()
    const { driver, root } = await mount(disk)
    await writeText(root, "a.txt", "a1")
    disk.holding = true
    const first = driver.sync(0n)
    await disk.barrierHeld()
    await writeText(root, "b.txt", "b1")
    const throughB = driver.currentMutationSeq()
    const second = driver.sync(0n)
    const clean = driver.sync(0n)
    disk.releaseBarriers()

    const [r1, r2, r3] = await Promise.all([first, second, clean])
    expect(r2.commit).toBe(r1.commit + 1n)
    expect(r2.throughMutation).toBe(throughB)
    expect(r3.commit).toBe(r2.commit)
    expect(driver.currentCommitSequence).toBe(r2.commit)
  })

  test("GC waits for the in-flight barrier before tracing", async () => {
    const disk = new HeldBarrierDisk()
    const { driver, root } = await mount(disk)
    await writeText(root, "a.txt", "a1")
    disk.holding = true
    const sync = driver.sync(0n)
    await disk.barrierHeld()
    const gc = track(driver.collectGarbage())
    await drainMicrotasks()
    expect(gc.settled()).toBe(false)
    disk.releaseBarriers()
    await sync
    await gc.promise
    // GC reads both superblock slots to find the roots it must keep; none of that while held.
    expect(disk.metaReadsWhileHeld).toBe(0)
  })

  test("a landed barrier retires every block its epoch allocated, including spilled stage blocks", async () => {
    const disk = new HeldBarrierDisk()
    const { driver } = await mount(disk)
    // An append past the stage flush threshold (64 blocks) spills blocks to disk before the commit.
    const stage = await driver.openFileStage({ mode: 0o644 })
    await driver.appendFileStage(stage, new Uint8Array(80 * BLOCK_SIZE).fill(0x99))
    disk.holding = true
    const sync = driver.sync(0n)
    await disk.barrierHeld()
    await driver.appendFileStage(stage, new Uint8Array(BLOCK_SIZE).fill(0x98))
    disk.releaseBarriers()
    await sync
    const owned = (driver as unknown as { epochAllocatedPbns: Set<bigint> }).epochAllocatedPbns
    const pending = (driver as unknown as { pendingBlocks: Map<bigint, Uint8Array> }).pendingBlocks
    // Only the working epoch's allocations stay rollback-owned.
    expect(owned.size).toBeGreaterThan(0)
    for (const pbn of owned) expect(pending.has(pbn)).toBe(true)
  })

  test("retrying a timed-out unmount persists writes on both sides of the timeout", async () => {
    const disk = new HeldBarrierDisk()
    const { driver, engine, root, mounted } = await mount(disk)
    await writeText(root, "first", "before unmount")
    await root.close()
    const beforeDriverRelease = async () => {
      await driver.sync(0n)
    }
    disk.holding = true
    const result = errnoOf(engine.unmount(mounted.id, { beforeDriverRelease, commitTimeoutMs: 0 }))
    try {
      await disk.barrierHeld()
      expect(await result).toBe(Errno.EIO)
      expect(driver.isReleased).toBe(false)
      const resumed = await engine.openRoot("/")
      await writeText(resumed, "second", "after timeout")
      await resumed.close()
    } finally {
      disk.releaseBarriers()
    }
    await engine.unmount(mounted.id, { beforeDriverRelease })
    const recovered = await mount(disk.cloneAfterCrash(), false)
    expect(await readText(recovered.root, "first")).toBe("before unmount")
    expect(await readText(recovered.root, "second")).toBe("after timeout")
    await recovered.root.close()
    await recovered.engine.unmount(recovered.mounted.id)
  })

  test("release with a barrier in flight refuses new work and persists everything acknowledged", async () => {
    const disk = new HeldBarrierDisk()
    const { driver, root } = await mount(disk)
    await writeText(root, "a.txt", "a1")
    disk.holding = true
    const sync = driver.sync(0n)
    await disk.barrierHeld()
    await writeText(root, "b.txt", "b1")
    const throughB = driver.currentMutationSeq()

    const release = track(driver.release())
    expect(await errnoOf(writeText(root, "c.txt", "c1"))).toBe(Errno.EIO)
    await drainMicrotasks()
    expect(release.settled()).toBe(false)
    disk.releaseBarriers()
    await sync
    await release.promise

    expect(driver.releaseReceipt?.throughMutation).toBe(throughB)
    const reopened = await mount(disk.cloneAfterCrash(), false)
    expect(await readText(reopened.root, "a.txt")).toBe("a1")
    expect(await readText(reopened.root, "b.txt")).toBe("b1")
    expect(await readText(reopened.root, "c.txt")).toBeUndefined()
  })

  test("release of a clean volume waits for the barrier in flight before closing the disk", async () => {
    const disk = new HeldBarrierDisk()
    const { driver, root } = await mount(disk)
    await writeText(root, "a.txt", "a1")
    disk.holding = true
    const sync = driver.sync(0n)
    await disk.barrierHeld()
    const release = track(driver.release())
    await drainMicrotasks()
    expect(release.settled()).toBe(false)
    disk.releaseBarriers()
    const receipt = await sync
    await release.promise
    expect(driver.releaseReceipt?.commit).toBe(receipt.commit)
    const reopened = await mount(disk.cloneAfterCrash(), false)
    expect(await readText(reopened.root, "a.txt")).toBe("a1")
  })

  test("an operation receipt names the commit that contains the operation", async () => {
    const disk = new HeldBarrierDisk()
    const { driver, root } = await mount(disk)
    await writeText(root, "a.txt", "a1")
    disk.holding = true
    const sync = driver.sync(0n)
    await disk.barrierHeld()
    const op = (durable: boolean) =>
      driver.replaceSymlinkWithReceipt(driver.rootInode, enc.encode("ln"), enc.encode("a.txt"), {
        opId: "op-1",
        durable,
      })
    const first = op(false)
    disk.releaseBarriers()
    const inFlight = await sync
    await first
    const durable = await driver.sync(0n)
    expect(durable.commit).toBe(inFlight.commit + 1n)
    // The replay reports the commit recorded in the receipt.
    const replay = await op(true)
    expect(replay.receipt.commit).toBe(durable.commit)
  })

  test("a sync queued behind a freeze whose pre-barrier write fails rejects", async () => {
    const disk = new HeldBarrierDisk()
    const { driver, root } = await mount(disk)
    await writeText(root, "a.txt", "a1")
    disk.holdingWrites = true
    const first = driver.sync(0n)
    await disk.writeHeld()
    const second = driver.sync(0n)
    const release = driver.release()
    disk.faults.shortWriteNext = true
    disk.releaseWrites()
    expect(await errnoOf(first)).toBe(Errno.EIO)
    expect(await errnoOf(second)).toBe(Errno.EIO)
    expect(await errnoOf(release)).toBe(Errno.EIO)
  })

  test("a rollback leaves the durable watermark at the last surviving mutation", async () => {
    const disk = new HeldBarrierDisk()
    const { driver, root } = await mount(disk)
    await writeText(root, "a.txt", "a1")
    const kept = (await driver.sync(0n)).throughMutation
    await writeText(root, "b.txt", "b1")
    disk.faults.shortWriteNext = true
    expect(await errnoOf(driver.sync(0n))).toBe(Errno.EIO)
    expect(driver.currentMutationSeq()).toBe(kept)
    await driver.rotateFallbackSlot()
    expect((await driver.sync(BigInt(Number.MAX_SAFE_INTEGER))).throughMutation).toBe(kept)
  })

  test("O_SYNC rejects a rolled-back write even after its sequence is reused", async () => {
    const disk = new HeldBarrierDisk()
    const { driver, root } = await mount(disk)
    const file = await root.open("sync.txt", { access: "write", create: true, sync: true })
    const durable = await driver.sync(0n)
    const apply = driver.apply.bind(driver)
    driver.apply = async (caller, operation) => {
      const applied = await apply(caller, operation)
      if (operation.kind !== "write") return applied
      disk.faults.shortWriteNext = true
      expect(await errnoOf(driver.sync(0n))).toBe(Errno.EIO)
      await apply(caller, { ...operation, bytes: enc.encode("other") })
      expect((await driver.sync(0n)).throughMutation).toBe(durable.throughMutation + 1n)
      return applied
    }

    try {
      expect(await errnoOf(file.write(enc.encode("discarded")))).toBe(Errno.EIO)
      expect(await file.seek(0n, "current")).toBe(0n)
      const reopened = await mount(disk.cloneAfterCrash(), false)
      expect(await readText(reopened.root, "sync.txt")).toBe("other")
    } finally {
      await file.close()
      await driver.release()
    }
  })

  test("streamed O_SYNC append places its first frame at the surviving EOF", async () => {
    const disk = new FaultingMemoryDisk()
    const { driver, root } = await mount(disk)
    await writeText(root, "append.txt", "a")
    await driver.sync(0n)
    const pending = await root.open("append.txt", { access: "write", append: true })
    await pending.write(enc.encode("zzz"))
    await pending.close()
    const file = await root.open("append.txt", { access: "write", append: true, sync: true })
    const frames = [enc.encode("x"), enc.encode("y")]
    let frame = 0

    const pullFrame = async () => {
      if (frame === 0) {
        disk.faults.shortWriteNext = true
        expect(await errnoOf(driver.sync(0n))).toBe(Errno.EIO)
      }
      return frames[frame++]
    }

    try {
      const count = await file.writeFramed(pullFrame)
      expect(count).toBe(2)
      expect(await file.seek(0n, "current")).toBe(3n)
      const reopened = await mount(disk.cloneAfterCrash(), false)
      expect(await readText(reopened.root, "append.txt")).toBe("axy")
    } finally {
      await file.close()
      await driver.release()
    }
  })

  test("streamed append resumes at EOF when a mounted driver returns no newOffset", async () => {
    const engine = new VfsEngine()
    const driver = new TmpfsDriver({ budget: engine.tmpfsBudget })
    await engine.mount({ at: "/", driver })
    const root = await engine.openRoot("/")
    await writeText(root, "append.txt", "abc")
    const file = await root.open("append.txt", { access: "write", append: true, sync: true })
    const apply = driver.apply.bind(driver)
    driver.apply = async (caller, operation) => ({
      ...(await apply(caller, operation)),
      inode: undefined,
      newOffset: undefined,
    })

    try {
      const frames = [enc.encode("x"), enc.encode("y")]
      expect(await file.writeFramed(async () => frames.shift())).toBe(2)
      expect(await file.seek(0n, "current")).toBe(5n)
      expect(await readText(root, "append.txt")).toBe("abcxy")
    } finally {
      await file.close()
      await driver.release()
    }
  })

  test.each(["inode returned", "no inode returned"])(
    "streamed O_SYNC keeps the first append frame when EOF lookup fails (%s)",
    async (shape) => {
      const returnsInode = shape === "inode returned"
      const disk = new FaultingMemoryDisk()
      const { driver, root } = await mount(disk)
      await writeText(root, "append.txt", "abc")
      await driver.sync(0n)
      const file = await root.open("append.txt", { access: "write", append: true, sync: true })
      const apply = driver.apply.bind(driver)
      const getattr = driver.getattr.bind(driver)
      let failLookup = false
      driver.apply = async (caller, operation) => {
        const applied = await apply(caller, operation)
        if (operation.kind !== "write") return applied
        failLookup = true
        return {
          ...applied,
          newOffset: undefined,
          inode: returnsInode ? applied.inode : undefined,
        }
      }
      driver.getattr = async (caller, inode) => {
        if (failLookup) throw new VfsErrnoError(Errno.EIO, "EOF lookup failed")
        return getattr(caller, inode)
      }

      try {
        const frames = [enc.encode("x"), enc.encode("y")]
        const write = file.writeFramed(async () => frames.shift())
        if (returnsInode) expect(await write).toBe(2)
        else expect(await errnoOf(write)).toBe(Errno.EIO)
        const reopened = await mount(disk.cloneAfterCrash(), false)
        expect(await readText(reopened.root, "append.txt")).toBe(returnsInode ? "abcxy" : "abcx")
      } finally {
        await file.close()
        await driver.release()
      }
    },
  )

  test("streamed O_SYNC reports a watch change before a rename during its barrier", async () => {
    const disk = new HeldBarrierDisk()
    const { driver, root } = await mount(disk)
    const file = await root.open("before.txt", { access: "write", create: true, sync: true })
    await driver.sync(0n)
    const watcher = root.watch({ recursive: true })[Symbol.asyncIterator]()
    const first = watcher.next()
    disk.holdPublishAt = disk.publishes + 1
    const frames = [enc.encode("hello")]
    const write = track(file.writeFramed(async () => frames.shift()))

    try {
      await disk.barrierHeld()
      await root.rename("before.txt", "after.txt")
      disk.releaseBarriers()
      expect(await write.promise).toBe(5)
      const batch = await first
      if (batch.done || batch.value.kind !== "changes") throw new Error("Expected a watch change")
      expect(batch.value.changes.map(({ kind, path }) => [kind, dec.decode(path)])).toEqual([
        ["modify", "before.txt"],
      ])
      const reopened = await mount(disk.cloneAfterCrash(), false)
      expect(await readText(reopened.root, "before.txt")).toBe("hello")
    } finally {
      disk.releaseBarriers()
      await write.promise.catch(() => undefined)
      await watcher.return?.()
      await file.close()
      await driver.release()
    }
  })

  test("streamed O_SYNC counts applied bytes when a watch lookup fails", async () => {
    const disk = new HeldBarrierDisk()
    const { driver, root } = await mount(disk)
    const file = await root.open("watched.txt", { access: "write", create: true, sync: true })
    await driver.sync(0n)
    const watcher = root.watch({ recursive: true })[Symbol.asyncIterator]()
    const first = watcher.next()
    const getParentLinks = driver.getParentLinks.bind(driver)
    let lookups = 0
    driver.getParentLinks = async (inode, limit) => {
      if (++lookups === 2) throw new VfsErrnoError(Errno.EIO, "watch read failed")
      return getParentLinks(inode, limit)
    }

    try {
      const frames = [enc.encode("x"), enc.encode("y")]
      expect(await file.writeFramed(async () => frames.shift())).toBe(2)
      expect(await file.seek(0n, "current")).toBe(2n)
      expect((await first).value?.kind).toBe("changes")
      expect((await watcher.next()).value).toEqual({ kind: "gap", reason: "overflow" })
      const reopened = await mount(disk.cloneAfterCrash(), false)
      expect(await readText(reopened.root, "watched.txt")).toBe("xy")
    } finally {
      await watcher.return?.()
      await file.close()
      await driver.release()
    }
  })

  test("streamed O_SYNC counts applied bytes when a namespace listener throws", async () => {
    const disk = new HeldBarrierDisk()
    const { driver, engine, root } = await mount(disk)
    const file = await root.open("listener.txt", { access: "write", create: true, sync: true })
    await driver.sync(0n)
    let calls = 0
    let delivered = 0
    const stopThrowing = engine.onNamespaceChange(() => {
      if (++calls === 2) throw new Error("listener failed")
    })
    const stopCounting = engine.onNamespaceChange(() => {
      delivered++
    })

    try {
      const frames = [enc.encode("x"), enc.encode("y")]
      expect(await file.writeFramed(async () => frames.shift())).toBe(2)
      expect(await file.seek(0n, "current")).toBe(2n)
      expect(delivered).toBe(2)
      const reopened = await mount(disk.cloneAfterCrash(), false)
      expect(await readText(reopened.root, "listener.txt")).toBe("xy")
    } finally {
      stopThrowing()
      stopCounting()
      await file.close()
      await driver.release()
    }
  })

  test("streamed O_SYNC settles the accepted prefix when the next pull rejects", async () => {
    const disk = new HeldBarrierDisk()
    const { driver, root } = await mount(disk)
    const file = await root.open("partial.txt", { access: "write", create: true, sync: true })
    await driver.sync(0n)
    let first = true

    try {
      const count = await file.writeFramed(async () => {
        if (!first) throw new VfsErrnoError(Errno.EIO, "continuation failed")
        first = false
        return enc.encode("x")
      })
      expect(count).toBe(1)
      expect(await file.seek(0n, "current")).toBe(1n)
      const prefix = await mount(disk.cloneAfterCrash(), false)
      expect(await readText(prefix.root, "partial.txt")).toBe("x")
      expect(await file.write(enc.encode("z"))).toBe(1)
      const reopened = await mount(disk.cloneAfterCrash(), false)
      expect(await readText(reopened.root, "partial.txt")).toBe("xz")
    } finally {
      await file.close()
      await driver.release()
    }
  })

  test.each([1, 2, 3])(
    "streamed O_SYNC counts only the durable prefix after frame %i rolls back",
    async (failFrame) => {
      const disk = new HeldBarrierDisk()
      const { driver, engine } = await mount(disk)
      const supervisor = new LaneSupervisor()
      const dispatcher = new VfsKernelDispatcher(engine, supervisor, {
        maxFramedWriteBytes: LANE_PAYLOAD_BYTES,
      })
      const lane = supervisor.admitLane()
      const channel = new MessageChannel()
      dispatcher.attachLane(lane.view, channel.port1, { caller: ROOT_CALLER })
      const guest = new VfsGuestClient({
        laneId: lane.view.laneId,
        sab: lane.view.sab,
        doorbellPort: channel.port2,
        ownerEpoch: lane.ownerEpoch,
        caller: ROOT_CALLER,
      })

      try {
        const fd = await guest.open("/framed.bin", { access: "write", create: true, sync: true })
        await driver.sync(0n)
        const apply = driver.apply.bind(driver)
        let frames = 0
        let failedBarrier: Promise<ErrnoCode | undefined> | undefined
        driver.apply = async (caller, operation) => {
          const applied = await apply(caller, operation)
          if (operation.kind !== "write") return applied
          frames++
          if (failedBarrier) {
            disk.releaseBarriers()
            expect(await failedBarrier).toBe(Errno.EIO)
            return applied
          }
          if (failFrame === 3 && frames === 2) {
            disk.holdPublishAt = disk.publishes + 1
            disk.failPublishAt = disk.holdPublishAt
            failedBarrier = errnoOf(driver.sync(0n))
            await disk.barrierHeld()
            return applied
          }
          if (frames === failFrame) {
            disk.faults.shortWriteNext = true
            expect(await errnoOf(driver.sync(0n))).toBe(Errno.EIO)
            return applied
          }
          if (frames < failFrame) await driver.sync(0n)
          return applied
        }
        const prefix = new Uint8Array(LANE_PAYLOAD_BYTES).fill(0x61)
        const tail = new Uint8Array(LANE_PAYLOAD_BYTES).fill(0x62)
        const chunks = failFrame === 3 ? [prefix, tail, tail] : [prefix, tail]
        const write = guest.writev(fd, chunks)
        const expected = failFrame === 1 ? 0 : prefix.length
        if (expected === 0) expect(await errnoOf(write)).toBe(Errno.EIO)
        else expect(await write).toBe(expected)
        expect(await guest.seek(fd, 0n, "current")).toBe(BigInt(expected))
        const reopened = await mount(disk.cloneAfterCrash(), false)
        const actual = (await reopened.root.readFile("framed.bin")).bytes
        expect(actual).toEqual(prefix.subarray(0, expected))
      } finally {
        disk.releaseBarriers()
        guest.close()
        await dispatcher.close()
        await driver.release()
      }
    },
  )

  test("release covers a mutation admitted while an earlier freeze was writing", async () => {
    const disk = new HeldBarrierDisk()
    const { driver, root } = await mount(disk)
    await writeText(root, "a.txt", "a1")
    disk.holdingWrites = true
    const first = driver.sync(0n)
    await disk.writeHeld()
    const mkdir = root.mkdir("later", { mode: 0o755 })
    await drainMicrotasks()
    const release = driver.release()
    disk.releaseWrites()
    await first
    await mkdir
    await release
    const reopened = await mount(disk.cloneAfterCrash(), false)
    expect((await reopened.root.stat("later")).kind).toBe("directory")
  })

  test("a waiting sync returns the exact commit that contains its epoch", async () => {
    const disk = new HeldBarrierDisk()
    const { driver, root } = await mount(disk)
    await writeText(root, "a.txt", "a1")
    disk.holding = true
    const first = driver.sync(0n)
    await disk.barrierHeld()
    await writeText(root, "b.txt", "b1")
    const second = driver.sync(0n)
    await drainMicrotasks()
    const rotations = [driver.rotateFallbackSlot(), driver.rotateFallbackSlot()]
    disk.releaseBarriers()
    const a = await first
    const b = await second
    await Promise.all(rotations)
    expect(b.commit).toBe(a.commit + 1n)
    expect(driver.currentCommitSequence).toBe(a.commit + 2n)
  })

  test("worker disposal lets an admitted sync finish before closing a volume's disk", async () => {
    const failing = new HeldBarrierDisk()
    const held = new HeldBarrierDisk()
    const first = await mount(failing)
    const second = await DiskfsDriver.open(held, { formatIfEmpty: true })
    const host = new VfsKernelWorkerHost()
    const internals = host as unknown as {
      engine: VfsEngine
      initialized: boolean
      mountedDisks: { workspace: string; driver: DiskfsDriver; closeDisk: () => Promise<void> }[]
    }
    await internals.engine.mount({ at: "/", driver: first.driver })
    await internals.engine.mount({ at: "/second", driver: second, createMountPoint: true })
    internals.initialized = true
    internals.mountedDisks.push(
      { workspace: "first", driver: first.driver, closeDisk: () => failing.close() },
      { workspace: "second", driver: second, closeDisk: () => held.close() },
    )
    const secondRoot = await internals.engine.openRoot("/second")
    await writeText(secondRoot, "a.txt", "a1")
    held.holding = true
    const inFlight = second.sync(0n)
    await held.barrierHeld()
    await writeText(secondRoot, "b.txt", "b1")
    const admitted = second.sync(0n)
    // The first volume fails its final sync, so disposal moves on while the second is mid-sync.
    await writeText(first.root, "x.txt", "x1")
    failing.faults.shortWriteNext = true
    const disposed = host.dispose().catch((err: unknown) => err)
    await drainMicrotasks()
    held.releaseBarriers()
    await inFlight
    await admitted
    expect(await disposed).toBeDefined()
    const reopened = await mount(held.cloneAfterCrash(), false)
    expect(await readText(reopened.root, "b.txt")).toBe("b1")
  })

  test("a waiting sync settles on its own landed epoch even when a later publication fails", async () => {
    const disk = new HeldBarrierDisk()
    const { driver, root } = await mount(disk)
    await writeText(root, "a.txt", "a1")
    disk.holding = true
    const first = driver.sync(0n)
    await disk.barrierHeld()
    await writeText(root, "b.txt", "b1")
    const second = driver.sync(0n)
    await drainMicrotasks()
    const landsB = driver.rotateFallbackSlot()
    const fails = driver.rotateFallbackSlot()
    // A is already in publishRoot; next come B (first rotation) and the second rotation.
    disk.failPublishAt = disk.publishes + 2
    disk.releaseBarriers()
    const a = await first
    await landsB
    expect(await errnoOf(fails)).toBe(Errno.EIO)
    const b = await second
    expect(b.commit).toBe(a.commit + 1n)
    const reopened = await mount(disk.cloneAfterCrash(), false)
    expect(await readText(reopened.root, "b.txt")).toBe("b1")
  })

  test("whole-volume sync and release fail when admitted work rolls back before their turn", async () => {
    const disk = new HeldBarrierDisk()
    const { driver, root } = await mount(disk)
    await writeText(root, "a.txt", "a1")
    disk.holdingWrites = true
    const first = driver.sync(0n)
    await disk.writeHeld()
    const mkdir = root.mkdir("later", { mode: 0o755 })
    await drainMicrotasks()
    const rotation = driver.rotateFallbackSlot()
    const whole = driver.sync(BigInt(Number.MAX_SAFE_INTEGER))
    const release = driver.release()
    // A's freeze is inside its (held) batch write; the next one is the rotation's freeze.
    disk.failBatchAt = disk.batches + 1
    disk.releaseWrites()
    await first
    await mkdir
    expect(await errnoOf(rotation)).toBe(Errno.EIO)
    expect(await errnoOf(whole)).toBe(Errno.EIO)
    expect(await errnoOf(release)).toBe(Errno.EIO)
  })

  test("durable watch watermarks never move backwards", async () => {
    const disk = new HeldBarrierDisk()
    const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true })
    const engine = new VfsEngine()
    await engine.mount({ at: "/", driver })
    const root = await engine.openRoot("/")
    const ac = new AbortController()
    const iter = root.watch({ recursive: true, signal: ac.signal })[Symbol.asyncIterator]()
    const receipt = (commit: bigint) =>
      ({ kind: "durable", volume: driver.volumeId, commit, throughMutation: commit }) as const
    await engine.notifyDurableCommit(driver.volumeId, receipt(3n))
    await engine.notifyDurableCommit(driver.volumeId, receipt(2n))
    await engine.notifyDurableCommit(driver.volumeId, receipt(4n))
    const seen: bigint[] = []
    for (let i = 0; i < 2; i++) {
      const next = await iter.next()
      if (next.done || next.value.kind !== "durable") break
      seen.push(next.value.receipt.commit)
    }
    ac.abort()
    expect(seen).toEqual([3n, 4n])
  })

  test("a waiting sync settles when its epoch lands, not after later queued publications", async () => {
    const disk = new HeldBarrierDisk()
    const { driver, root } = await mount(disk)
    await writeText(root, "a.txt", "a1")
    disk.holding = true
    const first = driver.sync(0n)
    await disk.barrierHeld()
    await writeText(root, "b.txt", "b1")
    const second = track(driver.sync(0n))
    await drainMicrotasks()
    const landsB = driver.rotateFallbackSlot()
    const later = driver.rotateFallbackSlot()
    // A is already in publishRoot; B (first rotation) lands, the second rotation's is held.
    disk.holdPublishAt = disk.publishes + 2
    disk.releaseBarriers()
    const a = await first
    await landsB
    await disk.barrierHeld()
    await drainMicrotasks()
    expect(second.settled()).toBe(true)
    expect((await second.promise).commit).toBe(a.commit + 1n)
    disk.releaseBarriers()
    await later
  })

  test("release still reclaims an orphan whose last reference dropped just before it", async () => {
    const disk = new HeldBarrierDisk()
    const { driver, root } = await mount(disk)
    const fd = await root.open("gone.txt", { access: "write", create: true })
    await fd.write(enc.encode("x"))
    const ino = (await root.stat("gone.txt")).ino
    await root.unlink("gone.txt")
    // Keep the chain busy so the reclaim queues behind a freeze, then release right away.
    disk.holdingWrites = true
    const sync = driver.sync(0n)
    await disk.writeHeld()
    await fd.close()
    const release = driver.release()
    disk.releaseWrites()
    await sync
    await release
    const reopened = await DiskfsDriver.open(disk.cloneAfterCrash({ readOnly: true }), {})
    const caller = { contextKey: 1, uid: 0, gid: 0, umask: 0 }
    expect(await errnoOf(reopened.getattr(caller, ino))).toBe(Errno.ENOENT)
  })

  test("a sync whose epoch rolled back fails at once, not after a later publication", async () => {
    const disk = new HeldBarrierDisk()
    const { driver, root } = await mount(disk)
    await writeText(root, "a.txt", "a1")
    disk.holding = true
    const first = driver.sync(0n)
    await disk.barrierHeld()
    await writeText(root, "b.txt", "b1")
    const second = track(driver.sync(0n))
    await drainMicrotasks()
    const failsB = driver.rotateFallbackSlot()
    const later = driver.rotateFallbackSlot()
    // The first rotation's freeze of B fails before its barrier; the second rotation's is held.
    disk.failBatchAt = disk.batches + 1
    disk.holdPublishAt = disk.publishes + 1
    disk.releaseBarriers()
    await first
    expect(await errnoOf(failsB)).toBe(Errno.EIO)
    await disk.barrierHeld()
    await drainMicrotasks()
    expect(second.settled()).toBe(true)
    expect(await errnoOf(second.promise)).toBe(Errno.EIO)
    disk.releaseBarriers()
    await later
  })
})
