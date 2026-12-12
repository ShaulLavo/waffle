import { afterEach, expect, test } from "bun:test"
import { ENOSPC } from "../core/control/errno.js"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { DiskfsDriver } from "../vfs/diskfs/engine.js"
import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { FsContextTable } from "../vfs/kernel/index.js"
import {
  VfsRuntimeClient,
  allocateVfsIdentity,
  createIdentityAllocator,
  type VfsConnection,
} from "../vfs/runtime-bridge.js"
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js"
import { LaneSupervisor, VfsGuestClient, VfsKernelDispatcher } from "../vfs/transport/index.js"
import { LANE_PAYLOAD_BYTES } from "../vfs/transport/lane-layout.js"
import type { CallerContext } from "../vfs/types.js"
import { atomicHost } from "./fixtures/wasi-atomic-host"

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup()
})
const encode = (value: string) => new TextEncoder().encode(value)
const decode = (value: Uint8Array | undefined) => new TextDecoder().decode(value)

async function errnoOf(action: Promise<unknown>): Promise<number> {
  try {
    await action
    return 0
  } catch (error) {
    if (error instanceof VfsErrnoError) return error.errno
    throw error
  }
}

async function rejection(action: Promise<unknown>): Promise<unknown> {
  try {
    await action
  } catch (error) {
    return error
  }
  throw new Error("expected the operation to fail")
}

/** A page-owned filesystem whose kernel runs in its Worker, so page clients may block. */
async function pageFixture() {
  const filesystem = new SharedFilesystem({ storage: "memory" })
  await filesystem.ready()
  const clients: VfsRuntimeClient[] = []
  cleanups.push(async () => {
    for (const client of clients) client.dispose()
    await filesystem.dispose()
  })
  const client = () => {
    const created = new VfsRuntimeClient(filesystem.fork())
    clients.push(created)
    return created
  }
  return { filesystem, client }
}

/** An in-process kernel with a bounded tmpfs root; guests reach it over real SAB lanes. */
async function kernelFixture(tmpfsBytes = 64 * 1024 * 1024) {
  const budget = new TmpfsBudget(tmpfsBytes)
  const engine = new VfsEngine({ tmpfsBudget: budget })
  await engine.mount({
    at: "/",
    type: "tmpfs",
    driver: new TmpfsDriver({ budget, rootMode: 0o777, uid: 0, gid: 0 }),
  })
  const processTable = new FsContextTable(engine)
  const supervisor = new LaneSupervisor({ ownerEpoch: 1 })
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, { processTable })
  const allocator = createIdentityAllocator()
  const rootRevocation = new SharedArrayBuffer(4)
  const lanes: VfsGuestClient[] = []
  cleanups.push(async () => {
    await dispatcher.close()
    for (const lane of lanes) lane.close()
    supervisor.terminateOwner("test cleanup")
  })

  /** A connection for a guest Worker (or any thread that does not serve this kernel). */
  const connect = (): VfsConnection => {
    const identity = allocateVfsIdentity({ allocator, ownerEpoch: 1, rootRevocation })
    const admitted = supervisor.registerExternalLane(identity.laneId, identity.sab)
    const channel = new MessageChannel()
    dispatcher.attachLane(admitted.view, channel.port1, {
      caller: identity.caller,
      slotTable: identity.slotTable,
    })
    return { ...identity, port: channel.port2 }
  }

  /** An async lane on this thread for context `context`. */
  const lane = (context: number): VfsGuestClient => {
    const caller: CallerContext = { contextKey: context, uid: 0, gid: 0, umask: 0o022 }
    // One allocator names every lane, so a guest connection never reuses a lane id.
    const identity = allocateVfsIdentity({ allocator, ownerEpoch: 1, rootRevocation })
    const admitted = supervisor.registerExternalLane(identity.laneId, identity.sab)
    const channel = new MessageChannel()
    dispatcher.attachLane(admitted.view, channel.port1, { caller })
    const client = new VfsGuestClient({
      laneId: admitted.view.laneId,
      sab: admitted.view.sab,
      doorbellPort: channel.port2,
      ownerEpoch: supervisor.ownerEpoch,
      caller,
    })
    lanes.push(client)
    return client
  }
  return { budget, engine, dispatcher, connect, lane }
}

function startGuest() {
  const worker = new Worker(new URL("./fixtures/filesystem-atomic-guest.ts", import.meta.url).href)
  cleanups.push(() => worker.terminate())
  return worker
}

function nextMessage<T>(worker: Worker): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    worker.onmessage = ({ data }) => resolve(data as T)
    worker.onerror = reject
  })
}

test("concurrent creates atomically reuse an entry for O_CREAT and reject it for O_EXCL or mkdir", async () => {
  const k = await kernelFixture()
  const first = k.lane(10)
  const second = k.lane(20)
  for (const exclusive of [false, true]) {
    const name = exclusive ? "/exclusive" : "/shared"
    const options = { access: "readwrite", create: true, exclusive, mode: 0o644 } as const
    const results = await Promise.allSettled([
      first.open(name, options),
      second.open(name, options),
    ])
    const opened = results.filter((result) => result.status === "fulfilled")
    const failed = results.filter((result) => result.status === "rejected")
    if (exclusive) {
      expect(opened).toHaveLength(1)
      expect(failed).toHaveLength(1)
      expect(failed[0]!.reason).toMatchObject({ errno: Errno.EEXIST })
      continue
    }
    expect(failed).toHaveLength(0)
    const [a, b] = opened.map((result) => (result as PromiseFulfilledResult<number>).value)
    // Both opens name the one entry that exists; neither replaced the other's file.
    expect((await second.fstat(b!)).ino).toBe((await first.fstat(a!)).ino)
  }
  const dirs = await Promise.allSettled([first.mkdir("/dir", 0o755), second.mkdir("/dir", 0o755)])
  expect(dirs.filter((result) => result.status === "fulfilled")).toHaveLength(1)
  expect(dirs.find((result) => result.status === "rejected")).toMatchObject({
    reason: { errno: Errno.EEXIST },
  })
})

test("host writeFile exclusive creation reuses the atomic create path", async () => {
  const { filesystem, client } = await pageFixture()
  const host = filesystem.host
  const exclusive = (path: string, text: string) =>
    errnoOf(host.writeFile(path, encode(text), { exclusive: true }))
  expect(await exclusive("/created", "winner")).toBe(0)
  expect(await exclusive("/created", "clobber")).toBe(Errno.EEXIST)
  expect(await filesystem.readText("/created")).toBe("winner")
  // The page API reports the same collision with the WASI EEXIST code.
  expect(
    await rejection(filesystem.writeFile("/created", "clobber", { exclusive: true })),
  ).toMatchObject({
    errno: 20,
  })
  await filesystem.mkdirp("/directory")
  expect(await exclusive("/directory", "not a directory")).toBe(Errno.EEXIST)
  // A trailing slash names a directory: never create a regular file there.
  expect(await exclusive("/new/", "not a file")).toBe(Errno.EISDIR)
  expect(await filesystem.lookup("/new")).toBeUndefined()
  expect(await exclusive("/fresh/file/", "not a file")).toBe(Errno.ENOENT)
  expect(await filesystem.lookup("/fresh")).toBeUndefined()
  expect(await exclusive("/directory/.", "not a directory")).toBe(Errno.EEXIST)
  expect(await exclusive("/", "not root")).toBe(Errno.EEXIST)
  expect(await exclusive("/created/child", "not nested")).toBe(Errno.ENOTDIR)
  // `..` is resolved against real directories: a missing component is ENOENT, not skipped.
  expect(await exclusive("/new/.", "not a file")).toBe(Errno.ENOENT)
  expect(await exclusive("/missing/../x", "not a file")).toBe(Errno.ENOENT)
  expect(await filesystem.lookup("/missing")).toBeUndefined()
  expect(await filesystem.lookup("/x")).toBeUndefined()
  await filesystem.mkdirp("/a")
  expect(await exclusive("/a/../canonical", "canonical")).toBe(0)
  expect(await filesystem.readText("/canonical")).toBe("canonical")
  const canonical = await filesystem.lookup("/canonical")
  expect(canonical).toMatchObject({
    kind: "file",
    ino: expect.any(Number),
    mtime: expect.any(Number),
  })
  expect(await filesystem.lookup("/a/../canonical")).toEqual(canonical)
  await filesystem.writeFile("/a/./nested/file", "nested", { exclusive: true })
  expect(await filesystem.readText("/a/nested/file")).toBe("nested")
  await filesystem.writeFile("/a/./nested/file", "ordinary")
  expect(await filesystem.readText("/a/nested/file")).toBe("ordinary")
  expect(await filesystem.readText("/a/./nested/file")).toBe("ordinary")
  // Racing exclusive creators from the page and a guest process: exactly one wins.
  const guest = client()
  const outcomes = await Promise.allSettled([
    host.writeFile("/race", encode("first"), { exclusive: true }),
    Promise.resolve().then(() => {
      const root = guest.preopen("/")
      const path = guest.resolve(root, "race", false)
      if (typeof path === "number") throw new Error(`resolve failed: ${path}`)
      const created = guest.create(path, "file", true)
      if (typeof created === "object") throw Object.assign(new Error("exists"), created)
      guest.release(created)
    }),
  ])
  expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1)
  expect(outcomes.filter((result) => result.status === "rejected")).toHaveLength(1)
  expect(["first", ""]).toContain((await filesystem.readText("/race")) ?? "missing")
})

test("host writes can register more than 4095 filesystem nodes", async () => {
  const { filesystem, client } = await pageFixture()
  for (let index = 0; index < 24000; index++)
    await filesystem.writeFile(`/node-${index}`, new Uint8Array())
  await filesystem.writeFile("/node-23999", "beyond the old node ceiling")
  const guest = client()
  const root = guest.preopen("/")
  const path = guest.resolve(root, "node-23999")
  if (typeof path === "number" || path.node === undefined) throw new Error("node-23999 missing")
  guest.retain(path.node)
  const bytes = new Uint8Array(64)
  const count = guest.read(path.node, [bytes], 0)
  guest.release(path.node)
  expect(decode(bytes.subarray(0, count))).toBe("beyond the old node ceiling")
  expect(await filesystem.lookup("/node-23999")).toMatchObject({ kind: "file" })
}, 60000)

test("tmpfs node metadata is bounded by the budget and removed entries return their charge", async () => {
  const k = await kernelFixture(256 * 1024)
  const lane = k.lane(30)
  const baseline = k.budget.used
  const create = async (name: string) => {
    const fd = await lane.open(name, { access: "write", create: true, exclusive: true })
    await lane.closeFd(fd)
  }
  let exhaustedAt = -1
  for (let index = 0; index < 100000; index++) {
    const errno = await errnoOf(create(`/bounded-${index}`))
    if (errno === 0) continue
    expect(errno).toBe(Errno.ENOSPC)
    exhaustedAt = index
    break
  }
  expect(exhaustedAt).toBeGreaterThan(100)
  expect(await errnoOf(lane.stat(`/bounded-${exhaustedAt}`))).toBe(Errno.ENOENT)
  // Removing one entry frees exactly enough for one replacement.
  await lane.unlink("/bounded-0")
  expect(await errnoOf(create("/bounded-reuse"))).toBe(0)
  expect(await errnoOf(create("/bounded-after-reuse"))).toBe(Errno.ENOSPC)
  expect(await errnoOf(lane.stat("/bounded-0"))).toBe(Errno.ENOENT)
  for (let index = 1; index < exhaustedAt; index++) await lane.unlink(`/bounded-${index}`)
  await lane.unlink("/bounded-reuse")
  expect(k.budget.used).toBe(baseline)
}, 120000)

test("persistent exclusive creation does not hydrate an existing cold file", async () => {
  const disk = new FaultingMemoryDisk()
  const writer = await DiskfsDriver.open(disk, { formatIfEmpty: true })
  const warm = new VfsEngine()
  await warm.mount({ at: "/", driver: writer })
  const warmRoot = await warm.openRoot("/")
  const payload = new Uint8Array(2 * 1024 * 1024).fill(0x63)
  const file = await warmRoot.open("cold", { access: "write", create: true })
  await file.write(payload)
  await file.close()
  await warmRoot.sync()
  await warmRoot.close()
  await writer.release()

  const coldDisk = disk.cloneAfterCrash()
  const driver = await DiskfsDriver.open(coldDisk)
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver })
  const root = await engine.openRoot("/")
  try {
    coldDisk.readCount = 0
    const created = root.open("cold", { access: "write", create: true, exclusive: true })
    expect(await errnoOf(created)).toBe(Errno.EEXIST)
    // The collision is decided from metadata; none of the 512 data blocks were read.
    expect(coldDisk.readCount).toBeLessThan(24)
    const reread = await root.open("./cold", { access: "read" })
    const bytes = new Uint8Array(payload.byteLength)
    expect(await reread.read(bytes, { offset: 0n })).toBe(payload.byteLength)
    await reread.close()
    expect(bytes).toEqual(payload)
  } finally {
    await root.close()
    await driver.release()
  }
})

test("an empty write preserves a stored file and its cursor, including with O_APPEND", async () => {
  const k = await kernelFixture()
  const lane = k.lane(40)
  for (const append of [false, true]) {
    const fd = await lane.open("/stored", { access: "write", create: true, append })
    await lane.write(fd, encode("seed"))
    await lane.seek(fd, 1n, "set")
    const before = await lane.fstat(fd)
    expect(await lane.write(fd, new Uint8Array())).toBe(0)
    expect(await lane.fstat(fd)).toEqual(before)
    expect(await lane.seek(fd, 0n, "current")).toBe(1n)
    await lane.closeFd(fd)
  }
})

test("serialized append requests choose EOF with their writes and return each writer's own end offset", async () => {
  const k = await kernelFixture()
  const first = k.lane(40)
  const second = k.lane(41)
  const seed = await first.open("/shared", { access: "write", create: true })
  await first.write(seed, encode("seed"))
  await first.closeFd(seed)
  const a = await first.open("/shared", { access: "write", append: true })
  const b = await second.open("/shared", { access: "write", append: true })
  const results = await Promise.all([
    first.appendFd(a, encode("first")),
    second.appendFd(b, encode("second")),
  ])
  const ordered = results
    .map((result, index) => ({ ...result, text: ["first", "second"][index]! }))
    .toSorted((x, y) => x.offset - y.offset)
  expect(ordered[0]!.offset).toBe(4 + ordered[0]!.written)
  expect(ordered[1]!.offset).toBe(4 + ordered[0]!.written + ordered[1]!.written)
  const check = await first.open("/shared", { access: "read" })
  const bytes = new Uint8Array(32)
  const count = await first.read(check, bytes, 0n)
  expect(decode(bytes.subarray(0, count))).toBe(`seed${ordered[0]!.text}${ordered[1]!.text}`)
  expect(await errnoOf(second.appendFd(999999, encode("bad")))).toBe(Errno.EBADF)
})

for (const exclusive of [false, true])
  test(`WASI path_open handles a creator between resolve and create (exclusive=${exclusive})`, async () => {
    const { filesystem, client } = await pageFixture()
    const fs = client()
    const racer = client()
    const first = atomicHost(fs)
    const second = atomicHost(racer)
    cleanups.push(() => {
      first.wasi.descriptors.dispose()
      second.wasi.descriptors.dispose()
    })
    const resolve = fs.resolve.bind(fs)
    let competingFd: number | undefined
    fs.resolve = (directory, path, followFinal, rooted) => {
      const snapshot = resolve(directory, path, followFinal, rooted)
      if (
        path === "raced" &&
        typeof snapshot !== "number" &&
        snapshot.node === undefined &&
        competingFd === undefined
      ) {
        // Restore before the nested open, retaining the first caller's missing-path snapshot.
        fs.resolve = resolve
        const competing = second.open("raced", 1)
        expect(competing.error).toBe(0)
        competingFd = competing.fd
        racer.writeFile("/raced", encode("do not replace"))
      }
      return snapshot
    }
    const opened = first.open("raced", exclusive ? 5 : 1)
    expect(opened.error).toBe(exclusive ? 20 : 0)
    expect(await filesystem.readText("/raced")).toBe("do not replace")
    if (exclusive) expect(opened.fd).toBe(0xdeadbeef)
    else {
      const handleOf = (host: typeof first, fd: number) =>
        (host.wasi.descriptors.get(fd)!.resource as { handle: number }).handle
      expect(fs.stat(handleOf(first, opened.fd)).ino).toBe(
        racer.stat(handleOf(second, competingFd!)).ino,
      )
    }
    expect(first.errors).toEqual([])
  })

for (const exclusive of [false, true])
  test(`worker-backed WASI passes O_EXCL through the create transport (exclusive=${exclusive})`, async () => {
    const { filesystem } = await pageFixture()
    const worker = startGuest()
    const result = nextMessage<{
      error: number
      fd: number
      sameInode?: boolean
      errors: string[]
    }>(worker)
    const connection = filesystem.fork()
    const racer = filesystem.fork()
    worker.postMessage({ scenario: "create", connection, racer, exclusive }, [
      connection.port,
      racer.port,
    ])
    const opened = await result
    expect(opened.error).toBe(exclusive ? 20 : 0)
    if (exclusive) expect(opened.fd).toBe(0xdeadbeef)
    else expect(opened.sameInode).toBe(true)
    expect(opened.errors).toEqual([])
    expect(await filesystem.readText("/raced")).toBe("winner")
  })

test("WASI append uses the atomic end offset, refreshes grown guest memory, and leaves pwrite positioned", async () => {
  const { filesystem, client } = await pageFixture()
  await filesystem.writeFile("/shared", "seed")
  const fs = client()
  const other = client()
  const host = atomicHost(fs)
  cleanups.push(() => host.wasi.descriptors.dispose())
  const { fd } = host.open("shared", 0, 1)
  const duplicate = host.wasi.descriptors.dup(fd)
  host.iovecs([encode("a"), encode("bc")])
  const write = fs.write.bind(fs)
  let sequentialWrites = 0
  fs.write = (handle, chunks, offset) => {
    if (offset !== undefined) return write(handle, chunks, offset)
    sequentialWrites++
    // Another writer got there first. The caller must use the offset selected inside append.
    const root = other.preopen("/")
    const path = other.resolve(root, "shared")
    if (typeof path === "number" || path.node === undefined) throw new Error("missing shared")
    other.retain(path.node)
    expect(other.append(path.node, [encode("other")])).toEqual({ written: 5, offset: 9 })
    other.release(path.node)
    const result = write(handle, chunks)
    host.memory.grow(1)
    return result
  }
  fs.stat = () => {
    throw new Error("append must not sample EOF in a separate stat")
  }
  expect(host.calls.fd_write!(duplicate, 0, 2, 1024)).toBe(0)
  expect(sequentialWrites).toBe(1)
  expect(host.view().getUint32(1024, true)).toBe(3)
  expect(host.tell(fd)).toBe(12)
  expect(await filesystem.readText("/shared")).toBe("seedotherabc")
  host.iovecs([encode("P")])
  expect(host.calls.fd_pwrite!(fd, 0, 1, 0n, 1024)).toBe(0)
  expect(sequentialWrites).toBe(1)
  expect(host.tell(fd)).toBe(12)
  expect(await filesystem.readText("/shared")).toBe("Peedotherabc")
  expect(host.errors).toEqual([])
})

test("WASI failed and empty appends preserve the description offset and failed output count", async () => {
  const { filesystem, client } = await pageFixture()
  await filesystem.writeFile("/shared", "seed")
  const fs = client()
  const host = atomicHost(fs)
  cleanups.push(() => host.wasi.descriptors.dispose())
  const { fd } = host.open("shared", 0, 1)
  const write = fs.write.bind(fs)
  fs.write = () => -ENOSPC
  host.iovecs([encode("no")])
  host.view().setUint32(1024, 1234, true)
  expect(host.calls.fd_write!(fd, 0, 1, 1024)).toBe(ENOSPC)
  expect(host.view().getUint32(1024, true)).toBe(1234)
  expect(host.tell(fd)).toBe(0)
  // A single empty vector still reaches the kernel, which leaves the append offset alone.
  fs.write = write
  host.iovecs([new Uint8Array()])
  expect(host.calls.fd_write!(fd, 0, 1, 1024)).toBe(0)
  expect(host.view().getUint32(1024, true)).toBe(0)
  expect(host.tell(fd)).toBe(0)
  expect(host.errors).toEqual([])
})

test("two real WASI workers append multi-frame iovecs atomically", async () => {
  const { filesystem } = await pageFixture()
  await filesystem.writeFile("/shared", "seed")
  // Each append spans more than one 64 KiB lane frame.
  const sizes = [LANE_PAYLOAD_BYTES + 7, 13]
  const size = sizes[0]! + sizes[1]!
  const workers = [65, 66].map((byte) => {
    const worker = startGuest()
    const ready = Promise.withResolvers<void>()
    const writing = Promise.withResolvers<void>()
    const result = Promise.withResolvers<{
      error: number
      written: number
      offset: number
      errors: string[]
    }>()
    worker.onmessage = ({ data }) => {
      if (data.ready) ready.resolve()
      else if (data.writing) writing.resolve()
      else result.resolve(data)
    }
    worker.onerror = (error) => {
      ready.resolve()
      writing.resolve()
      result.reject(error)
    }
    const connection = filesystem.fork()
    worker.postMessage({ connection, byte, sizes }, [connection.port])
    return {
      worker,
      byte,
      ready: ready.promise,
      writing: writing.promise,
      result: result.promise,
    }
  })
  await Promise.all(workers.map((worker) => worker.ready))
  for (const worker of workers) worker.worker.postMessage("write")
  await Promise.all(workers.map((worker) => worker.writing))
  const results = await Promise.all(
    workers.map(async (worker) => ({ ...(await worker.result), byte: worker.byte })),
  )
  results.sort((a, b) => a.offset - b.offset)
  expect(
    results.map((result) => ({
      error: result.error,
      written: result.written,
      offset: result.offset,
      errors: result.errors,
    })),
  ).toEqual([
    { error: 0, written: size, offset: 4 + size, errors: [] },
    { error: 0, written: size, offset: 4 + size * 2, errors: [] },
  ])
  const bytes = (await filesystem.readFile("/shared"))!
  expect(bytes.length).toBe(4 + size * 2)
  expect(bytes.subarray(0, 4)).toEqual(encode("seed"))
  expect(bytes.subarray(4, 4 + size)).toEqual(new Uint8Array(size).fill(results[0]!.byte))
  expect(bytes.subarray(4 + size)).toEqual(new Uint8Array(size).fill(results[1]!.byte))
})

test("a WASI fd_write returns ENOSPC when the tmpfs budget is full and leaves the file unchanged", async () => {
  const k = await kernelFixture(256 * 1024)
  const lane = k.lane(50)
  const filler = await lane.open("/full", { access: "write", create: true })
  await lane.write(filler, new Uint8Array(k.budget.available - 64 * 1024))
  await lane.closeFd(filler)
  await lane.closeFd(await lane.open("/shared", { access: "write", create: true }))
  const worker = startGuest()
  const result = nextMessage<{ error: number; errors: string[] }>(worker)
  const guest = k.connect()
  worker.postMessage({ connection: guest, scenario: "enospc", sizes: [128 * 1024] }, [guest.port])
  expect(await result).toEqual({ error: 51, errors: [] })
  expect((await lane.stat("/shared")).size).toBe(0n)
})

const WriteGate = { CLOSED: 0, OPEN: 1 } as const

test("a parked write stays invisible and lets empty writes finish before it commits", async () => {
  const { filesystem, client } = await pageFixture()
  await filesystem.writeFile("/shared", "seed")
  const lane = client().client
  const plain = await lane.open("/shared", { access: "write" })
  const append = await lane.open("/shared", { access: "write", append: true })
  const worker = startGuest()
  const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  const release = () => {
    Atomics.store(gate, 0, WriteGate.OPEN)
    Atomics.notify(gate, 0)
  }
  const parked = nextMessage<{ writing: boolean }>(worker)
  const guest = filesystem.fork()
  const size = LANE_PAYLOAD_BYTES * 3
  worker.postMessage(
    { connection: guest, scenario: "parkwrite", sizes: [size], gate: gate.buffer },
    [guest.port],
  )
  expect(await parked).toEqual({ writing: true })
  const sibling = new VfsRuntimeClient(filesystem.connectSibling(guest))
  cleanups.push(() => sibling.dispose())
  const shared = await sibling.client.stat("/shared")
  const writers: number[] = []
  for (const fd of sibling.client.listSlots()) {
    const stat = await sibling.client.fstat(fd)
    if (stat.dev === shared.dev && stat.ino === shared.ino) writers.push(fd)
  }
  expect(writers).toHaveLength(1)
  // The kernel keeps serving everyone else, and nobody observes a torn write.
  await filesystem.mkdirp("/inspect")
  expect(await filesystem.readText("/shared")).toBe("seed")
  const finished = nextMessage<{ error: number; written: number; errors: string[] }>(worker)
  const hangCap = setTimeout(release, 10_000)
  try {
    const empty = new Uint8Array()
    expect(await lane.write(plain, empty)).toBe(0)
    expect(await lane.write(append, empty)).toBe(0)
    expect(await sibling.client.write(writers[0]!, empty)).toBe(0)
    expect(Atomics.load(gate, 0)).toBe(WriteGate.CLOSED)
  } finally {
    clearTimeout(hangCap)
    release()
  }
  expect(await finished).toEqual({ error: 0, written: size, errors: [] })
  await lane.closeFd(plain)
  await lane.closeFd(append)
  expect(await filesystem.readFile("/shared")).toEqual(new Uint8Array(size).fill(90))
}, 30_000)

test("killing a writer parked between frames leaves the kernel serving and the file writable", async () => {
  const { filesystem } = await pageFixture()
  await filesystem.writeFile("/shared", "seed")
  const worker = startGuest()
  const parked = nextMessage<{ writing: boolean }>(worker)
  const guest = filesystem.fork()
  const size = LANE_PAYLOAD_BYTES * 3
  worker.postMessage(
    {
      connection: guest,
      scenario: "parkwrite",
      sizes: [size],
      gate: new SharedArrayBuffer(4),
    },
    [guest.port],
  )
  expect(await parked).toEqual({ writing: true })
  worker.terminate()
  await filesystem.quiesce(guest)
  // The kernel abandons the write: the file holds either nothing of it or an accepted prefix.
  const after = (await filesystem.readFile("/shared"))!
  if (decode(after) !== "seed") {
    expect(after.length).toBeLessThanOrEqual(size)
    expect(after.every((byte) => byte === 90)).toBe(true)
  }
  await filesystem.writeFile("/shared", "live")
  expect(await filesystem.readText("/shared")).toBe("live")
})
