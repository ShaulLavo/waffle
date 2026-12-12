import * as fc from "@shaulavo/standards/dist/fast-check.js"
import { closeProcess } from "./fixtures/dispatcher-probes.js"
import { mountDefaultEphemeral } from "./fixtures/ephemeral-mounts.js"
import { describe, expect, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { Wasi } from "../core/index.js"
import {
  F_GETLK,
  F_OFD_GETLK,
  F_OFD_SETLK,
  F_RDLCK,
  F_SETLK,
  F_SETLKW,
  F_UNLCK,
  F_WRLCK,
  LOCK_EX,
  LOCK_NB,
  LOCK_SH,
  LOCK_UN,
} from "../core/wasi/lock-commands.js"
import { releaseOriginOfd } from "../core/open-file.js"
import { installLibcProfile } from "../core/wasi/libc-profile.js"
import { RIGHTS_ALL, RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import type { FilesystemKernelFdToken } from "../proc/filesystem-codec.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { FsContextTable } from "../vfs/kernel/index.js"
import { VfsLockManager, type LockHolder, type LockIdentity } from "../vfs/locks.js"
import { VfsRuntimeClient, type VfsConnection, type VfsIdentity } from "../vfs/runtime-bridge.js"
import { LaneSupervisor, VfsGuestClient, VfsKernelDispatcher } from "../vfs/transport/index.js"
import type { CallerContext, LockRequest } from "../vfs/types.js"
import { guestFunction, guestModule } from "./fixtures/publication-wasm.js"

// WASI errno values returned by runtime_fs.fd_flock / fd_lock.
const EAGAIN = 6
const EBADF = 8
const EDEADLK = 16
const EFAULT = 21
const EINTR = 27
const EINVAL = 28
const EOVERFLOW = 61

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

// ---- VfsLockManager helpers ----

function inode(ino: number): LockIdentity {
  return { fsId: "lock-test", ino: BigInt(ino) }
}

function holder(pid: number, ofd = pid, fdId = ofd): LockHolder {
  return { pid, ofdId: BigInt(ofd), fdId: BigInt(fdId) }
}

/** Run one lock request and return its POSIX errno (0 on success). */
async function attempt(
  locks: VfsLockManager,
  target: LockIdentity,
  owner: LockHolder,
  request: LockRequest,
): Promise<number> {
  try {
    await locks.lock(target, owner, request)
    return 0
  } catch (error) {
    if (error instanceof VfsErrnoError) return error.errno
    throw error
  }
}

function flock(
  locks: VfsLockManager,
  ino: number,
  owner: LockHolder,
  type: LockRequest["type"],
  wait = false,
  signal?: AbortSignal,
): Promise<number> {
  return attempt(locks, inode(ino), owner, {
    style: "flock",
    type,
    wait,
    ...(signal ? { signal } : {}),
  })
}

function range(
  locks: VfsLockManager,
  ino: number,
  owner: LockHolder,
  type: LockRequest["type"],
  start: number,
  length: number,
  options: { readonly style?: "posix" | "ofd"; readonly wait?: boolean; signal?: AbortSignal } = {},
): Promise<number> {
  return attempt(locks, inode(ino), owner, {
    style: options.style ?? "posix",
    type,
    start: BigInt(start),
    length: BigInt(length),
    wait: options.wait ?? false,
    ...(options.signal ? { signal: options.signal } : {}),
  })
}

function conflict(
  locks: VfsLockManager,
  ino: number,
  owner: LockHolder,
  type: "shared" | "exclusive",
  start: number,
  length: number,
  style: "posix" | "ofd" = "posix",
) {
  return locks.getRecordLock(inode(ino), owner, {
    style,
    type,
    start: BigInt(start),
    length: BigInt(length),
  })
}

const lockChange = fc.record({
  type: fc.constantFrom("shared", "exclusive", "unlock"),
  start: fc.integer({ min: 0, max: 15 }),
  length: fc.integer({ min: 0, max: 16 }),
})

async function checkRangeChanges(
  changes: readonly { type: LockRequest["type"]; start: number; length: number }[],
) {
  const locks = new VfsLockManager()
  const owner = holder(101)
  const observer = holder(202)
  // Byte 31 lies beyond every finite range. Only a zero length extends through it.
  const bytes = Array<LockRequest["type"]>(32).fill("unlock")
  for (const { type, start, length } of changes) {
    expect(await range(locks, 7, owner, type, start, length)).toBe(0)
    bytes.fill(type, start, length === 0 ? bytes.length : start + length)
    for (const [offset, mode] of bytes.entries()) {
      const found = conflict(locks, 7, observer, "exclusive", offset, 1)
      expect(found?.type ?? "unlock").toBe(mode)
    }
  }
}

/** A pending lock wait plus a race-free check that it is still parked. */
function parked(promise: Promise<number>) {
  let done = false
  void promise.then(() => {
    done = true
  })
  return {
    promise,
    async pending(): Promise<boolean> {
      await settle(5)
      return !done
    },
  }
}

// ---- WASI over the real VFS ----

function lockGuestModule() {
  return guestModule("runtime_fs", [
    { name: "fd_flock", parameters: ["i32", "i32"] },
    { name: "fd_lock", parameters: ["i32", "i32", "i32", "i32", "i64", "i64", "i32"] },
  ])
}

/** A synchronous WASI process on the page thread; the kernel runs in its filesystem Worker. */
function makeWasi(client: VfsRuntimeClient) {
  const memory = new WebAssembly.Memory({ initial: 4 })
  const wasi = new Wasi({
    args: ["lock-guest"],
    env: {},
    fs: client,
    preopens: { "/": "/" },
    namespaces: { env: { memory } },
    stdout() {},
    stderr() {},
    sleep() {},
  })
  const mod = lockGuestModule()
  const instance = new WebAssembly.Instance(mod, wasi.imports(mod))
  wasi.start(instance)
  const closeMod = guestModule("wasi_snapshot_preview1", [
    { name: "fd_close", parameters: ["i32"] },
  ])
  const closeInst = new WebAssembly.Instance(closeMod, wasi.imports(closeMod))
  return {
    wasi,
    memory,
    fdFlock: guestFunction(instance, "fd_flock"),
    fdLock: guestFunction(instance, "fd_lock"),
    fdClose: guestFunction(closeInst, "fd_close"),
  }
}

function openFile(
  wasi: Wasi,
  client: VfsRuntimeClient,
  path: string,
  rights: bigint = RIGHTS_ALL,
): number {
  const root = client.preopen("/")
  const resolved = client.resolve(root, path, true, true)
  if (typeof resolved === "number" || resolved.node === undefined)
    throw new Error(
      `failed to resolve ${path}: ${typeof resolved === "number" ? `errno ${resolved}` : "no node"}`,
    )
  const handle = resolved.node
  client.retain(handle)
  const resource = { kind: "file" as const, handle, append: false, fdflags: 0 }
  return wasi.descriptors.open(resource, rights, 0n, () => releaseOriginOfd(client, resource))
}

function readConflict(memory: WebAssembly.Memory, ptr: number) {
  const view = new DataView(memory.buffer)
  return {
    type: view.getUint32(ptr, true),
    pid: view.getInt32(ptr + 4, true),
    start: view.getBigInt64(ptr + 8, true),
    len: view.getBigInt64(ptr + 16, true),
  }
}

interface LockResult {
  readonly errno: number
  readonly conflict?: {
    readonly type: number
    readonly pid: number
    readonly start: string
    readonly len: string
  }
}

interface GuestWorkerHandle {
  readonly identity: VfsIdentity
  readonly interrupt: Int32Array
  call<T = unknown>(payload: Record<string, unknown>): Promise<T>
  open(path: string): Promise<number>
  close(fd: number): Promise<number>
  flock(fd: number, operation: number): Promise<number>
  lock(fd: number, cmd: number, type: number, start: number, len: number): Promise<LockResult>
  terminate(): void
}

async function launchLockWorker(
  connection: VfsConnection,
  park?: SharedArrayBuffer,
): Promise<GuestWorkerHandle & { readonly wakeInterrupt: () => void }> {
  const interruptBuf = new SharedArrayBuffer(4)
  const parkView = park ? new Int32Array(park, 0, 1) : undefined
  const worker = new Worker(new URL("./fixtures/advisory-lock-worker.ts", import.meta.url).href, {
    type: "module",
  })
  const ready = Promise.withResolvers<void>()
  const pending = new Map<number, ReturnType<typeof Promise.withResolvers<unknown>>>()
  let nextId = 1
  worker.onmessage = ({ data }) => {
    if (data.ready) {
      ready.resolve()
      return
    }
    const entry = pending.get(data.id)
    if (!entry) return
    pending.delete(data.id)
    if ("error" in data) entry.reject(new Error(data.error))
    else entry.resolve(data.value)
  }
  worker.onerror = (event) => ready.reject(new Error(event.message))
  worker.postMessage(
    { init: true, connection, interrupt: interruptBuf, ...(park ? { park } : {}) },
    [connection.port],
  )
  await ready.promise
  const call = <T = unknown>(payload: Record<string, unknown>): Promise<T> => {
    const id = nextId++
    const deferred = Promise.withResolvers<unknown>()
    pending.set(id, deferred)
    worker.postMessage({ ...payload, id })
    return deferred.promise as Promise<T>
  }
  return {
    identity: connection,
    interrupt: new Int32Array(interruptBuf),
    wakeInterrupt: () => {
      if (!parkView) return
      Atomics.add(parkView, 0, 1)
      Atomics.notify(parkView, 0)
    },
    call,
    open: (path) => call<number>({ op: "open", path }),
    close: (fd) => call<number>({ op: "close", fd }),
    flock: (fd, operation) => call<number>({ op: "flock", fd, operation }),
    lock: (fd, cmd, type, start, len) =>
      call<LockResult>({
        op: "lock",
        fd,
        cmd,
        type,
        whence: 0,
        start: String(start),
        len: String(len),
      }),
    terminate() {
      worker.terminate()
    },
  }
}

/** One page-owned filesystem with real guest Workers, each its own kernel process. */
async function createLockFixture() {
  const filesystem = new SharedFilesystem({ storage: "memory" })
  await filesystem.ready()
  await filesystem.writeFile("/lock.dat", new Uint8Array(100))
  const workers: GuestWorkerHandle[] = []
  const clients: VfsRuntimeClient[] = []

  const spawnWorker = async (connection?: VfsConnection) => {
    let park: SharedArrayBuffer | undefined
    let conn = connection
    if (!conn) {
      park = new SharedArrayBuffer(4)
      conn = filesystem.connect(filesystem.createIdentity(), {
        sab: park,
        release() {},
        unproven() {},
        expose() {},
      })
    }
    const handle = await launchLockWorker(conn, park)
    workers.push(handle)
    return handle
  }

  /** Kill a guest the way the broker does: stop the Worker, then exit its kernel process. */
  const kill = async (handle: GuestWorkerHandle) => {
    handle.terminate()
    await filesystem.quiesce(handle.identity)
  }

  /**
   * Describe `fd` by the parent's kernel fd and clone it into a fresh child's pending kernel
   * record, as SPAWN_FDS does. The returned token names the child's clone.
   */
  const clone = async (parent: GuestWorkerHandle, fd: number) => {
    const described = await parent.call<FilesystemKernelFdToken>({ op: "export", fd })
    const staged = await filesystem.reserveSuccessor(parent.identity, { fds: [described.kernelFd] })
    await staged.populate()
    const token: FilesystemKernelFdToken = { ...described, kernelFd: staged.kernelFds[0]! }
    return { staged, token }
  }

  /** Clone `fd` into a fresh child process, start the child, and import the descriptor there. */
  const inherit = async (parent: GuestWorkerHandle, fd: number) => {
    const { staged, token } = await clone(parent, fd)
    const child = await spawnWorker(filesystem.connect(staged.identity))
    await staged.publish()
    const childFd = await child.call<number>({ op: "import", token })
    return { child, childFd }
  }

  const pageClient = () => {
    const client = new VfsRuntimeClient(filesystem.fork())
    clients.push(client)
    return client
  }

  const cleanup = async () => {
    for (const worker of workers) worker.terminate()
    for (const client of clients) client.dispose()
    await filesystem.dispose()
  }

  return {
    filesystem,
    spawnWorker,
    kill,
    clone,
    inherit,
    pageClient,
    cleanup,
  }
}

describe("VfsLockManager semantics", () => {
  test("flock shared/exclusive compatibility, Linux conversion drop, downgrade, and unlock", async () => {
    const locks = new VfsLockManager()
    const [a, b, c] = [holder(1), holder(2), holder(3)]
    expect(await flock(locks, 1, a, "shared")).toBe(0)
    expect(await flock(locks, 1, b, "shared")).toBe(0)
    // Non-conversion failed acquisition leaves existing locks untouched.
    expect(await flock(locks, 1, c, "exclusive")).toBe(Errno.EAGAIN)
    // Same-mode re-lock keeps the existing shared lock.
    expect(await flock(locks, 1, a, "shared")).toBe(0)
    // Linux flock(2) conversion: failed nonblocking SH -> EX drops the caller's prior LOCK_SH.
    expect(await flock(locks, 1, a, "exclusive")).toBe(Errno.EAGAIN)
    expect(await flock(locks, 1, c, "exclusive")).toBe(Errno.EAGAIN)
    expect(await flock(locks, 1, b, "unlock")).toBe(0)
    // Because `a` dropped LOCK_SH on the failed conversion, `c` now acquires LOCK_EX immediately.
    expect(await flock(locks, 1, c, "exclusive")).toBe(0)
    expect(await flock(locks, 1, c, "unlock")).toBe(0)
    expect(await flock(locks, 1, a, "exclusive")).toBe(0)
    expect(await flock(locks, 1, b, "shared")).toBe(Errno.EAGAIN)
    // Downgrade EX -> SH admits other shared holders.
    expect(await flock(locks, 1, a, "shared")).toBe(0)
    expect(await flock(locks, 1, b, "shared")).toBe(0)
  })

  test("blocking flock upgrade drops prior shared lock before sleeping so two upgraders do not deadlock", async () => {
    const locks = new VfsLockManager()
    const [a, b] = [holder(1), holder(2)]
    expect(await flock(locks, 1, a, "shared")).toBe(0)
    expect(await flock(locks, 1, b, "shared")).toBe(0)
    const abort = new AbortController()
    const waitA = parked(flock(locks, 1, a, "exclusive", true, abort.signal))
    expect(await waitA.pending()).toBe(true)
    // `a` gave up LOCK_SH before sleeping, so `b` upgrades immediately instead of deadlocking.
    expect(await flock(locks, 1, b, "exclusive", true)).toBe(0)
    expect(await waitA.pending()).toBe(true)
    abort.abort()
    expect(await waitA.promise).toBe(Errno.EINTR)
  })

  test("interrupted waits fail EINTR, now and later, while held and free locks still work", async () => {
    const locks = new VfsLockManager()
    const [a, b, c] = [holder(1), holder(2), holder(3)]
    expect(await flock(locks, 1, a, "exclusive")).toBe(0)
    const blocked = parked(flock(locks, 1, b, "exclusive", true))
    expect(await blocked.pending()).toBe(true)
    locks.interruptWaits()
    expect(await blocked.promise).toBe(Errno.EINTR)
    // A wait that would block fails at once; one that need not wait, or need not block, proceeds.
    expect(await flock(locks, 1, c, "exclusive", true)).toBe(Errno.EINTR)
    expect(await flock(locks, 1, c, "exclusive")).toBe(Errno.EAGAIN)
    expect(await flock(locks, 2, c, "exclusive", true)).toBe(0)
    expect(await flock(locks, 1, a, "unlock")).toBe(0)
    expect(await flock(locks, 1, b, "exclusive", true)).toBe(0)
  })

  test("POSIX range splitting, coalescing, upgrading, downgrading, and F_GETLK", async () => {
    const locks = new VfsLockManager()
    const [p1, p2] = [holder(101, 1), holder(202, 2)]
    expect(await range(locks, 7, p1, "exclusive", 0, 100)).toBe(0)
    expect(await range(locks, 7, p1, "unlock", 30, 30)).toBe(0)
    expect(await range(locks, 7, p2, "exclusive", 30, 30)).toBe(0)
    expect(conflict(locks, 7, p2, "shared", 10, 10)).toEqual({
      type: "exclusive",
      pid: 101,
      start: 0n,
      length: 30n,
    })
    expect(conflict(locks, 7, p2, "shared", 70, 0)).toEqual({
      type: "exclusive",
      pid: 101,
      start: 60n,
      length: 40n,
    })
    expect(await range(locks, 7, p1, "shared", 0, 30)).toBe(0)
    expect(await range(locks, 7, p2, "shared", 0, 20)).toBe(0)
    // Adjacent same-mode ranges coalesce into one [0,30) segment.
    expect(await range(locks, 7, p2, "shared", 20, 10)).toBe(0)
    expect(conflict(locks, 7, p1, "exclusive", 5, 1)).toEqual({
      type: "shared",
      pid: 202,
      start: 0n,
      length: 30n,
    })
    // Invalid ranges are rejected before touching the table.
    expect(await range(locks, 7, p1, "exclusive", -5, 10)).toBe(Errno.EINVAL)
  })

  test("POSIX range replacements agree with a byte map after each change", async () => {
    const changes = fc.array(lockChange, { minLength: 1, maxLength: 32, size: "max" })
    await fc.assert(fc.asyncProperty(changes, checkRangeChanges), { seed: 101, numRuns: 64 })
  })

  test("POSIX F_SETLKW detects 2-way and 3-way deadlocks with EDEADLK", async () => {
    const locks = new VfsLockManager()
    const [p11, p22, p33] = [holder(11), holder(22), holder(33)]
    expect(await range(locks, 9, p11, "exclusive", 0, 10)).toBe(0)
    expect(await range(locks, 9, p22, "exclusive", 10, 10)).toBe(0)
    expect(await range(locks, 9, p33, "exclusive", 20, 10)).toBe(0)
    const wait11 = parked(range(locks, 9, p11, "exclusive", 10, 10, { wait: true }))
    expect(await wait11.pending()).toBe(true)
    // 2-way: 22 waiting on 11 would close 22 -> 11 -> 22.
    expect(await range(locks, 9, p22, "exclusive", 0, 10, { wait: true })).toBe(Errno.EDEADLK)
    const wait22 = parked(range(locks, 9, p22, "exclusive", 20, 10, { wait: true }))
    expect(await wait22.pending()).toBe(true)
    // 3-way: 33 waiting on 11 would close 33 -> 11 -> 22 -> 33.
    expect(await range(locks, 9, p33, "exclusive", 0, 10, { wait: true })).toBe(Errno.EDEADLK)
    // OFD locks have no process owner, so the detector does not apply to them.
    locks.releaseAllForProcess(33)
    expect(await wait22.promise).toBe(0)
    locks.releaseAllForProcess(22)
    expect(await wait11.promise).toBe(0)
  })

  test("aborted blocking waits leave no phantom range or flock lock behind", async () => {
    const locks = new VfsLockManager()
    const [owner, peer, third] = [holder(1), holder(2), holder(3)]
    // Upgrade + extension: owner holds F_RDLCK [0,10) and waits for F_WRLCK [0,20) behind a peer.
    expect(await range(locks, 3, owner, "shared", 0, 10)).toBe(0)
    expect(await range(locks, 3, peer, "shared", 15, 1)).toBe(0)
    const abort = new AbortController()
    const upgrade = parked(
      range(locks, 3, owner, "exclusive", 0, 20, { wait: true, signal: abort.signal }),
    )
    expect(await upgrade.pending()).toBe(true)
    abort.abort()
    expect(await upgrade.promise).toBe(Errno.EINTR)
    // [0,10) is still exactly F_RDLCK and nothing beyond it was granted.
    expect(conflict(locks, 3, third, "exclusive", 0, 0)).toEqual({
      type: "shared",
      pid: 1,
      start: 0n,
      length: 10n,
    })
    expect(await range(locks, 3, third, "shared", 0, 10)).toBe(0)
    expect(await range(locks, 3, third, "exclusive", 10, 5)).toBe(0)

    // Flock conversion aborted while sleeping keeps Linux semantics: the prior lock is gone.
    expect(await flock(locks, 4, owner, "shared")).toBe(0)
    expect(await flock(locks, 4, peer, "shared")).toBe(0)
    const flockAbort = new AbortController()
    const convert = parked(flock(locks, 4, owner, "exclusive", true, flockAbort.signal))
    expect(await convert.pending()).toBe(true)
    flockAbort.abort()
    expect(await convert.promise).toBe(Errno.EINTR)
    expect(await flock(locks, 4, peer, "exclusive")).toBe(0)
    expect(await flock(locks, 4, peer, "unlock")).toBe(0)
    expect(await flock(locks, 4, third, "exclusive")).toBe(0)
  })

  test("partial middle F_UNLCK split enforces maxRangeLocks while whole-range unlock succeeds", async () => {
    const capped = new VfsLockManager({ maxRangeLocks: 1 })
    const [p1, p2] = [holder(1), holder(2)]
    expect(await range(capped, 1, p1, "exclusive", 0, 100)).toBe(0)
    // Splitting [0,100) into [0,20) and [40,100) would need 2 segments > maxRangeLocks(1).
    expect(await range(capped, 1, p1, "unlock", 20, 20)).toBe(Errno.ENOLCK)
    expect(conflict(capped, 1, p2, "shared", 25, 1)).toMatchObject({ start: 0n, length: 100n })
    // A prefix unlock keeps one segment and succeeds.
    expect(await range(capped, 1, p1, "unlock", 0, 20)).toBe(0)
    expect(conflict(capped, 1, p2, "shared", 0, 0)).toMatchObject({ start: 20n, length: 80n })
    // The table is full: an unrelated inode cannot take a new segment.
    expect(await range(capped, 2, p2, "exclusive", 0, 5)).toBe(Errno.ENOLCK)
    // Whole-range unlock drops to zero segments and frees the slot.
    expect(await range(capped, 1, p1, "unlock", 0, 0)).toBe(0)
    expect(conflict(capped, 1, p2, "exclusive", 0, 0)).toBeUndefined()
    expect(await range(capped, 2, p2, "exclusive", 0, 5)).toBe(0)
  })

  test("OFD churn leaves bounded metadata and byte-range/flock/waiter caps return ENOLCK while unlock succeeds", async () => {
    // With caps of 2, any leaked flock, OFD range or waiter record would exhaust the table.
    const churn = new VfsLockManager({ maxFlocks: 2, maxRangeLocks: 2, maxWaiters: 1 })
    const anchor = holder(1, 1)
    expect(await range(churn, 10, anchor, "shared", 0, 10, { style: "ofd" })).toBe(0)
    for (let i = 2; i <= 400; i++) {
      const ofd = holder(i, i)
      expect(await flock(churn, 10, ofd, "shared")).toBe(0)
      expect(await range(churn, 10, ofd, "shared", 0, 10, { style: "ofd" })).toBe(0)
      churn.releaseAllForOfd(inode(10), BigInt(i))
    }
    // Every slot is still free: two flocks, one more OFD range and one waiter all fit.
    expect(await flock(churn, 10, holder(500), "shared")).toBe(0)
    expect(await flock(churn, 10, holder(501), "shared")).toBe(0)
    expect(await range(churn, 10, holder(502), "shared", 20, 5, { style: "ofd" })).toBe(0)
    const blocked = parked(flock(churn, 10, holder(503), "exclusive", true))
    expect(await blocked.pending()).toBe(true)
    churn.releaseAllForOfd(inode(10), 500n)
    churn.releaseAllForOfd(inode(10), 501n)
    expect(await blocked.promise).toBe(0)

    const bounded = new VfsLockManager({ maxRangeLocks: 4, maxFlocks: 2, maxWaiters: 1 })
    const p1 = holder(1)
    for (let i = 0; i < 4; i++) {
      expect(await range(bounded, 1, p1, "exclusive", i * 10, 5)).toBe(0)
    }
    expect(await range(bounded, 1, p1, "exclusive", 100, 5)).toBe(Errno.ENOLCK)
    // Unlocking at the limit MUST succeed and free capacity.
    expect(await range(bounded, 1, p1, "unlock", 0, 5)).toBe(0)
    expect(await range(bounded, 1, p1, "exclusive", 100, 5)).toBe(0)

    // Flock limit + waiter limit return ENOLCK while LOCK_UN always succeeds.
    expect(await flock(bounded, 2, holder(1), "shared")).toBe(0)
    expect(await flock(bounded, 2, holder(2), "shared")).toBe(0)
    expect(await flock(bounded, 2, holder(3), "shared")).toBe(Errno.ENOLCK)
    const abort = new AbortController()
    const waiter = parked(flock(bounded, 2, holder(3), "exclusive", true, abort.signal))
    expect(await waiter.pending()).toBe(true)
    expect(await flock(bounded, 2, holder(4), "exclusive", true)).toBe(Errno.ENOLCK)
    expect(await flock(bounded, 2, holder(1), "unlock")).toBe(0)
    expect(await flock(bounded, 2, holder(3), "shared")).toBe(0)
    abort.abort()
    expect(await waiter.promise).toBe(Errno.EINTR)
  })
})

describe("runtime_fs advisory locks over the VFS WASI adapter", () => {
  test("fd_flock and fd_lock work with dup, rights, whence, negative len, invalid ops, and unlink", async () => {
    const f = await createLockFixture()
    try {
      await f.filesystem.writeFile("/a.txt", new Uint8Array(64))
      const client = f.pageClient()
      const { wasi, memory, fdFlock, fdLock, fdClose } = makeWasi(client)

      const fd1 = openFile(wasi, client, "a.txt", RIGHTS_ALL)
      const fd2 = openFile(wasi, client, "a.txt", RIGHTS_ALL)
      const roFd = openFile(wasi, client, "a.txt", RIGHT_FD_READ)
      const woFd = openFile(wasi, client, "a.txt", RIGHT_FD_WRITE)

      expect(fdFlock(fd1, LOCK_EX | LOCK_NB)).toBe(0)
      expect(fdFlock(fd2, LOCK_EX | LOCK_NB)).toBe(EAGAIN)
      expect(fdFlock(fd2, LOCK_SH | LOCK_NB)).toBe(EAGAIN)

      // dup shares the OFD: closing one dup keeps flock held until the last dup closes.
      const dupFd = wasi.descriptors.dup(fd1)
      expect(dupFd).toBeGreaterThanOrEqual(0)
      expect(fdClose(fd1)).toBe(0)
      expect(fdFlock(fd2, LOCK_EX | LOCK_NB)).toBe(EAGAIN)
      expect(fdClose(dupFd)).toBe(0)
      expect(fdFlock(fd2, LOCK_EX | LOCK_NB)).toBe(0)

      // flock works on a read-only fd and on a directory fd (fd 3 is the `/` preopen).
      expect(fdFlock(fd2, LOCK_UN)).toBe(0)
      expect(fdFlock(roFd, LOCK_EX | LOCK_NB)).toBe(0)
      expect(fdFlock(3, LOCK_EX | LOCK_NB)).toBe(0)
      expect(fdFlock(3, LOCK_UN)).toBe(0)

      // Invalid operations, non-lockable streams and bad fds.
      expect(fdFlock(fd2, 0)).toBe(EINVAL)
      expect(fdFlock(fd2, LOCK_SH | LOCK_EX)).toBe(EINVAL)
      expect(fdFlock(fd2, 16)).toBe(EINVAL)
      expect(fdFlock(1, LOCK_EX | LOCK_NB)).toBe(EINVAL)
      expect(fdFlock(999, LOCK_EX | LOCK_NB)).toBe(EBADF)

      // POSIX fcntl rights checks.
      expect(fdLock(roFd, F_SETLK, F_WRLCK, 0, 0n, 10n, 0)).toBe(EBADF)
      expect(fdLock(woFd, F_SETLK, F_RDLCK, 0, 0n, 10n, 0)).toBe(EBADF)
      expect(fdLock(roFd, F_SETLK, F_RDLCK, 0, 0n, 10n, 0)).toBe(0)

      // As Linux's fcntl, a closed descriptor is EBADF before the request is checked, and a bad
      // type or whence is EINVAL before the descriptor's access mode.
      const closedFd = 999
      const unknown = 99
      expect(fdLock(closedFd, unknown, F_WRLCK, 0, 0n, 10n, 0)).toBe(EBADF)
      expect(fdLock(closedFd, F_SETLK, unknown, 0, 0n, 10n, 0)).toBe(EBADF)
      expect(fdLock(closedFd, F_SETLK, F_WRLCK, unknown, 0n, 10n, 0)).toBe(EBADF)
      expect(fdLock(closedFd, F_GETLK, F_WRLCK, 0, 0n, 10n, memory.buffer.byteLength - 8)).toBe(
        EBADF,
      )
      expect(fdLock(fd2, unknown, F_WRLCK, 0, 0n, 10n, 0)).toBe(EINVAL)
      expect(fdLock(roFd, F_SETLK, unknown, 0, 0n, 10n, 0)).toBe(EINVAL)
      expect(fdLock(roFd, F_SETLK, F_WRLCK, unknown, 0n, 10n, 0)).toBe(EINVAL)
      // The range is checked before the access mode and an F_SETLK type, as flock_to_posix_lock does.
      const pastLargest = BigInt(Number.MAX_SAFE_INTEGER) + 1n
      expect(fdLock(roFd, F_SETLK, F_WRLCK, 0, -1n, 10n, 0)).toBe(EINVAL)
      expect(fdLock(roFd, F_SETLK, F_WRLCK, 2, -1000n, 10n, 0)).toBe(EINVAL)
      expect(fdLock(roFd, F_SETLK, F_WRLCK, 0, pastLargest, 0n, 0)).toBe(EOVERFLOW)
      expect(fdLock(roFd, F_SETLK, unknown, 0, pastLargest, 0n, 0)).toBe(EOVERFLOW)
      expect(fdLock(roFd, F_GETLK, unknown, 0, pastLargest, 0n, 0)).toBe(EINVAL)
      expect(fdLock(roFd, F_SETLK, F_UNLCK, 0, 0n, 10n, 0)).toBe(0)

      // OFD byte-range locks with SEEK_END + negative length.
      expect(fdLock(fd2, F_OFD_SETLK, F_WRLCK, 2, 0n, -16n, 0)).toBe(0)
      const conflictPtr = 128
      expect(fdLock(roFd, F_OFD_GETLK, F_RDLCK, 0, 50n, 4n, conflictPtr)).toBe(0)
      expect(readConflict(memory, conflictPtr)).toEqual({
        type: F_WRLCK,
        pid: -1,
        start: 48n,
        len: 16n,
      })

      // Invalid ranges, F_GETLK with F_UNLCK, and out-of-bounds out_ptr.
      expect(fdLock(fd2, F_GETLK, F_UNLCK, 0, 0n, 10n, conflictPtr)).toBe(EINVAL)
      expect(fdLock(fd2, F_OFD_GETLK, F_UNLCK, 0, 0n, 10n, conflictPtr)).toBe(EINVAL)
      expect(fdLock(fd2, F_SETLK, F_WRLCK, 0, -5n, 10n, 0)).toBe(EINVAL)
      expect(fdLock(fd2, F_SETLK, F_WRLCK, 0, BigInt(Number.MAX_SAFE_INTEGER) + 1n, 0n, 0)).toBe(
        EOVERFLOW,
      )
      expect(fdLock(fd2, F_GETLK, F_WRLCK, 0, 0n, 10n, memory.buffer.byteLength - 8)).toBe(EFAULT)

      // Unlink keeps the lock on the old inode; a new file at the same path has independent locks.
      expect(fdFlock(roFd, LOCK_UN)).toBe(0)
      expect(fdFlock(fd2, LOCK_EX | LOCK_NB)).toBe(0)
      expect(await f.filesystem.remove("/a.txt")).toBe(true)
      await f.filesystem.writeFile("/a.txt", new Uint8Array(16))
      const freshFd = openFile(wasi, client, "a.txt", RIGHTS_ALL)
      expect(fdFlock(freshFd, LOCK_EX | LOCK_NB)).toBe(0)
      expect(fdFlock(roFd, LOCK_SH | LOCK_NB)).toBe(EAGAIN)
      expect(fdFlock(fd2, LOCK_UN)).toBe(0)

      wasi.releasePosixLocks()
      wasi.descriptors.dispose()
    } finally {
      await f.cleanup()
    }
  })

  test("independent WASI processes sharing one filesystem have separate POSIX lock ownership by pid", async () => {
    const f = await createLockFixture()
    try {
      await f.filesystem.writeFile("/shared.txt", new Uint8Array(64))
      const clientA = f.pageClient()
      const clientB = f.pageClient()
      const a = makeWasi(clientA)
      const b = makeWasi(clientB)
      try {
        const aFd = openFile(a.wasi, clientA, "shared.txt", RIGHTS_ALL)
        const bFd1 = openFile(b.wasi, clientB, "shared.txt", RIGHTS_ALL)
        const bFd2 = openFile(b.wasi, clientB, "shared.txt", RIGHTS_ALL)

        expect(a.fdLock(aFd, F_SETLK, F_WRLCK, 0, 0n, 32n, 0)).toBe(0)
        expect(b.fdLock(bFd1, F_SETLK, F_WRLCK, 0, 0n, 32n, 0)).toBe(EAGAIN)
        expect(b.fdLock(bFd1, F_GETLK, F_WRLCK, 0, 0n, 32n, 128)).toBe(0)
        expect(readConflict(b.memory, 128)).toEqual({
          type: F_WRLCK,
          // Embedder identities run for no owner task: F_GETLK reports no holder pid.
          pid: 0,
          start: 0n,
          len: 32n,
        })

        // Closing bFd2 in process B must NOT release process A's POSIX lock.
        expect(b.fdClose(bFd2)).toBe(0)
        expect(b.fdLock(bFd1, F_SETLK, F_WRLCK, 0, 0n, 32n, 0)).toBe(EAGAIN)

        // Closing aFd in process A releases process A's POSIX lock -> process B acquires.
        expect(a.fdClose(aFd)).toBe(0)
        expect(b.fdLock(bFd1, F_SETLK, F_WRLCK, 0, 0n, 32n, 0)).toBe(0)
      } finally {
        a.wasi.releasePosixLocks()
        a.wasi.descriptors.dispose()
        b.wasi.releasePosixLocks()
        b.wasi.descriptors.dispose()
      }
    } finally {
      await f.cleanup()
    }
  })

  test("truncate by name, /dev/fd/N or /proc/self/fd/N keeps the process's POSIX locks", async () => {
    const f = await createLockFixture()
    try {
      await f.filesystem.writeFile("/held.txt", new Uint8Array(64))
      const clientA = f.pageClient()
      const clientB = f.pageClient()
      const a = makeWasi(clientA)
      const b = makeWasi(clientB)
      installLibcProfile(a.wasi)
      const truncateModule = guestModule("runtime_fs", [
        { name: "path_truncate", parameters: ["i32", "i32", "i32", "i64"] },
      ])
      const truncate = guestFunction(
        new WebAssembly.Instance(truncateModule, a.wasi.imports(truncateModule)),
        "path_truncate",
      )
      const root = 3
      const pathAt = 256
      try {
        const aFd = openFile(a.wasi, clientA, "held.txt", RIGHT_FD_READ)
        const bFd = openFile(b.wasi, clientB, "held.txt", RIGHTS_ALL)
        const lockFd = openFile(a.wasi, clientA, "held.txt", RIGHTS_ALL)
        expect(a.fdLock(lockFd, F_SETLK, F_WRLCK, 0, 0n, 32n, 0)).toBe(0)
        let size = 64n
        for (const name of [
          "held.txt",
          `dev/fd/${aFd}`,
          `proc/self/fd/${aFd}`,
          `dev/fd/${lockFd}`,
        ]) {
          const bytes = new TextEncoder().encode(name)
          new Uint8Array(a.memory.buffer).set(bytes, pathAt)
          expect([name, truncate(root, pathAt, bytes.length, size)]).toEqual([name, 0])
          // As on Linux, truncate opens and closes nothing, so process A still holds its lock.
          expect([name, b.fdLock(bFd, F_SETLK, F_WRLCK, 0, 0n, 32n, 0)]).toEqual([name, EAGAIN])
          size -= 16n
        }
        expect((await f.filesystem.readFile("/held.txt"))?.length).toBe(16)
      } finally {
        a.wasi.releasePosixLocks()
        a.wasi.descriptors.dispose()
        b.wasi.releasePosixLocks()
        b.wasi.descriptors.dispose()
      }
    } finally {
      await f.cleanup()
    }
  })

  test("DescriptorTable.close and closing a dup release POSIX locks on that inode", async () => {
    const f = await createLockFixture()
    try {
      await f.filesystem.writeFile("/t.txt", new Uint8Array(16))
      const client = f.pageClient()
      const { wasi, fdLock, fdClose } = makeWasi(client)
      const fd1 = openFile(wasi, client, "t.txt", RIGHTS_ALL)
      const fd2 = openFile(wasi, client, "t.txt", RIGHTS_ALL)
      expect(fdLock(fd1, F_SETLK, F_WRLCK, 0, 0n, 16n, 0)).toBe(0)
      const handle = (wasi.descriptors.get(fd1)!.resource as { handle: number }).handle
      const probe = () =>
        client.locks.getRangeLock(handle, "probe", { type: F_WRLCK, start: 0, len: 16 })
      // An OFD lock request on this description conflicts with the process's POSIX lock.
      // An embedder identity runs for no owner task: the holder reports no pid.
      expect(probe()).toMatchObject({ type: F_WRLCK, pid: 0 })
      // Closing via DescriptorTable.close directly releases POSIX locks.
      expect(wasi.descriptors.close(fd2)).toBe(true)
      expect(probe()).toEqual({ type: F_UNLCK, pid: 0, start: 0, len: 16 })
      // Closing a dup releases them too, although the shared description stays open.
      expect(fdLock(fd1, F_SETLK, F_WRLCK, 0, 0n, 16n, 0)).toBe(0)
      const dupFd = wasi.descriptors.dup(fd1)
      expect(fdClose(dupFd)).toBe(0)
      expect(probe()).toEqual({ type: F_UNLCK, pid: 0, start: 0, len: 16 })
      wasi.descriptors.dispose()
    } finally {
      await f.cleanup()
    }
  })

  test("closing ANY fd to an inode releases POSIX record locks while keeping flock on other OFDs", async () => {
    const f = await createLockFixture()
    try {
      const workerA = await f.spawnWorker()
      const workerB = await f.spawnWorker()

      const a1 = await workerA.open("lock.dat")
      const a2 = await workerA.open("lock.dat")
      const b1 = await workerB.open("lock.dat")

      expect(await workerA.lock(a1, F_SETLK, F_WRLCK, 0, 50)).toEqual({ errno: 0 })
      expect(await workerA.flock(a1, LOCK_EX | LOCK_NB)).toBe(0)

      expect(await workerB.lock(b1, F_SETLK, F_WRLCK, 0, 50)).toEqual({ errno: EAGAIN })
      expect(await workerB.flock(b1, LOCK_EX | LOCK_NB)).toBe(EAGAIN)
      expect(await workerB.lock(b1, F_GETLK, F_WRLCK, 10, 10)).toEqual({
        errno: 0,
        // Embedder identities run for no owner task: F_GETLK reports no holder pid.
        conflict: { type: F_WRLCK, pid: 0, start: "0", len: "50" },
      })

      // Closing a2 (a different fd to the same inode) releases POSIX record locks, NOT flock on a1.
      expect(await workerA.close(a2)).toBe(0)
      expect(await workerB.lock(b1, F_SETLK, F_WRLCK, 0, 50)).toEqual({ errno: 0 })
      expect(await workerB.flock(b1, LOCK_EX | LOCK_NB)).toBe(EAGAIN)

      // Closing a1 finally releases the flock.
      expect(await workerA.close(a1)).toBe(0)
      expect(await workerB.flock(b1, LOCK_EX | LOCK_NB)).toBe(0)
    } finally {
      await f.cleanup()
    }
  })

  test("process exit releases flock and POSIX locks and wakes blocked workers", async () => {
    const f = await createLockFixture()
    try {
      const holderWorker = await f.spawnWorker()
      const flockWaiter = await f.spawnWorker()
      const posixWaiter = await f.spawnWorker()

      const hFd = await holderWorker.open("lock.dat")
      const fFd = await flockWaiter.open("lock.dat")
      const pFd = await posixWaiter.open("lock.dat")

      expect(await holderWorker.flock(hFd, LOCK_EX | LOCK_NB)).toBe(0)
      expect(await holderWorker.lock(hFd, F_SETLK, F_WRLCK, 0, 0)).toEqual({ errno: 0 })

      // Start blocking flock and blocking F_SETLKW in separate real Worker threads.
      const blockingFlock = flockWaiter.flock(fFd, LOCK_EX)
      const blockingPosix = posixWaiter.lock(pFd, F_SETLKW, F_WRLCK, 0, 0)

      // Wait so the waiters park, then verify the kernel stays responsive to unrelated work.
      await settle()
      expect((await f.filesystem.stat("/"))?.kind).toBe("dir")
      expect(await f.filesystem.readFile("/lock.dat")).toEqual(new Uint8Array(100))

      // Simulate holder crash / SIGKILL: stop the worker without closing fds or unlocking.
      await f.kill(holderWorker)

      expect(await blockingFlock).toBe(0)
      expect(await blockingPosix).toEqual({ errno: 0 })
    } finally {
      await f.cleanup()
    }
  })

  test("inherited fd shares OFD flock until the last live holder closes or exits", async () => {
    const f = await createLockFixture()
    try {
      const parent = await f.spawnWorker()
      const contender = await f.spawnWorker()

      const parentFd = await parent.open("lock.dat")
      const contenderFd = await contender.open("lock.dat")

      expect(await parent.flock(parentFd, LOCK_EX | LOCK_NB)).toBe(0)
      expect(await contender.flock(contenderFd, LOCK_EX | LOCK_NB)).toBe(EAGAIN)

      const { child, childFd } = await f.inherit(parent, parentFd)

      // Parent closes its fd AND exits: the child still holds the OFD so the lock stays held.
      expect(await parent.close(parentFd)).toBe(0)
      await parent.call({ op: "dispose" })
      await f.kill(parent)
      expect(await contender.flock(contenderFd, LOCK_EX | LOCK_NB)).toBe(EAGAIN)

      // The child can downgrade and upgrade the shared OFD seamlessly.
      expect(await child.flock(childFd, LOCK_SH | LOCK_NB)).toBe(0)
      expect(await contender.flock(contenderFd, LOCK_SH | LOCK_NB)).toBe(0)
      expect(await contender.flock(contenderFd, LOCK_UN)).toBe(0)
      expect(await child.flock(childFd, LOCK_EX | LOCK_NB)).toBe(0)

      // Closing the child's fd releases the OFD lock -> contender acquires immediately.
      expect(await child.close(childFd)).toBe(0)
      expect(await contender.flock(contenderFd, LOCK_EX | LOCK_NB)).toBe(0)
    } finally {
      await f.cleanup()
    }
  })

  test("blocking F_SETLKW is interrupted by a pending signal with EINTR and leaves no kernel waiter", async () => {
    const f = await createLockFixture()
    try {
      const holderWorker = await f.spawnWorker()
      const waiter = await f.spawnWorker()

      const hFd = await holderWorker.open("lock.dat")
      const wFd = await waiter.open("lock.dat")
      expect(await holderWorker.lock(hFd, F_SETLK, F_WRLCK, 0, 0)).toEqual({ errno: 0 })

      // Start blocking F_SETLKW in the waiter, then deliver a signal after it parks.
      const blocked = waiter.lock(wFd, F_SETLKW, F_WRLCK, 0, 0)
      await settle()
      Atomics.store(waiter.interrupt, 0, 2) // SIGINT pending
      waiter.wakeInterrupt()
      expect(await blocked).toEqual({ errno: EINTR })

      // The cancelled wait left nothing queued: a later unlock grants no phantom lock.
      Atomics.store(waiter.interrupt, 0, 0)
      expect(await holderWorker.lock(hFd, F_SETLK, F_UNLCK, 0, 0)).toEqual({ errno: 0 })
      expect(await holderWorker.lock(hFd, F_SETLK, F_WRLCK, 0, 0)).toEqual({ errno: 0 })
      expect(await holderWorker.lock(hFd, F_SETLK, F_UNLCK, 0, 0)).toEqual({ errno: 0 })
      expect(await waiter.lock(wFd, F_SETLKW, F_WRLCK, 0, 0)).toEqual({ errno: 0 })

      // A blocking flock is interrupted the same way.
      expect(await holderWorker.flock(hFd, LOCK_EX | LOCK_NB)).toBe(0)
      const blockedFlock = waiter.flock(wFd, LOCK_EX)
      await settle()
      Atomics.store(waiter.interrupt, 0, 2)
      waiter.wakeInterrupt()
      expect(await blockedFlock).toBe(EINTR)
      Atomics.store(waiter.interrupt, 0, 0)
      expect(await holderWorker.flock(hFd, LOCK_UN)).toBe(0)
      expect(await waiter.flock(wFd, LOCK_EX | LOCK_NB)).toBe(0)
    } finally {
      await f.cleanup()
    }
  })

  test("blocking F_SETLKW detects deadlock across two real Worker threads with EDEADLK", async () => {
    const f = await createLockFixture()
    try {
      const workerA = await f.spawnWorker()
      const workerB = await f.spawnWorker()

      const aFd = await workerA.open("lock.dat")
      const bFd = await workerB.open("lock.dat")

      // A locks [0, 10), B locks [10, 20).
      expect(await workerA.lock(aFd, F_SETLK, F_WRLCK, 0, 10)).toEqual({ errno: 0 })
      expect(await workerB.lock(bFd, F_SETLK, F_WRLCK, 10, 10)).toEqual({ errno: 0 })

      // A blocks waiting for [10, 20).
      const waitA = workerA.lock(aFd, F_SETLKW, F_WRLCK, 10, 10)
      await settle()

      // B tries to block waiting for [0, 10) -> immediate EDEADLK.
      expect(await workerB.lock(bFd, F_SETLKW, F_WRLCK, 0, 10)).toEqual({ errno: EDEADLK })

      // B unlocks [10, 20) -> A unblocks and succeeds.
      expect(await workerB.lock(bFd, F_SETLK, F_UNLCK, 10, 10)).toEqual({ errno: 0 })
      expect(await waitA).toEqual({ errno: 0 })
    } finally {
      await f.cleanup()
    }
  })

  test("inherited flock survives child close and releases immediately when the last live fd closes", async () => {
    const f = await createLockFixture()
    try {
      const parent = await f.spawnWorker()
      const other = await f.spawnWorker()

      const pFd = await parent.open("lock.dat")
      const oFd = await other.open("lock.dat")
      expect(await parent.flock(pFd, LOCK_EX | LOCK_NB)).toBe(0)

      const { child, childFd } = await f.inherit(parent, pFd)

      // Child closes first: the parent still holds the OFD, so the lock stays held.
      expect(await child.close(childFd)).toBe(0)
      expect(await other.flock(oFd, LOCK_EX | LOCK_NB)).toBe(EAGAIN)

      // Parent closes the last live descriptor: the lock releases even while the child lives.
      expect(await parent.close(pFd)).toBe(0)
      expect(await other.flock(oFd, LOCK_EX | LOCK_NB)).toBe(0)
    } finally {
      await f.cleanup()
    }
  })

  test("lock acquired after inheriting an unlocked fd survives locker exit while a peer stays open", async () => {
    const f = await createLockFixture()
    try {
      const parent = await f.spawnWorker()
      const other = await f.spawnWorker()

      const pFd = await parent.open("lock.dat")
      const oFd = await other.open("lock.dat")

      // Share BEFORE acquiring any lock.
      const { child, childFd } = await f.inherit(parent, pFd)

      // Parent locks after sharing, then crashes without closing pFd.
      expect(await parent.flock(pFd, LOCK_EX | LOCK_NB)).toBe(0)
      await f.kill(parent)

      // The child still holds the shared OFD -> the lock MUST remain held.
      expect(await other.flock(oFd, LOCK_EX | LOCK_NB)).toBe(EAGAIN)

      // The child closes the last live descriptor -> the lock MUST release immediately.
      expect(await child.close(childFd)).toBe(0)
      expect(await other.flock(oFd, LOCK_EX | LOCK_NB)).toBe(0)
    } finally {
      await f.cleanup()
    }
  })

  test("inherited F_OFD_SETLK byte-range lock survives originator exit until the child closes", async () => {
    const f = await createLockFixture()
    try {
      const parent = await f.spawnWorker()
      const other = await f.spawnWorker()

      const pFd = await parent.open("lock.dat")
      const oFd = await other.open("lock.dat")
      expect(await parent.lock(pFd, F_OFD_SETLK, F_WRLCK, 0, 64)).toEqual({ errno: 0 })

      const { child, childFd } = await f.inherit(parent, pFd)
      await f.kill(parent)

      // The child still holds the OFD -> the F_OFD_SETLK range lock MUST stay held.
      expect(await other.lock(oFd, F_OFD_SETLK, F_WRLCK, 0, 64)).toEqual({ errno: EAGAIN })

      // The child closes -> the OFD range lock releases immediately.
      expect(await child.close(childFd)).toBe(0)
      expect(await other.lock(oFd, F_OFD_SETLK, F_WRLCK, 0, 64)).toEqual({ errno: 0 })
    } finally {
      await f.cleanup()
    }
  })

  test("an unadopted cloned OFD lock releases when the page rolls back the child's pending record", async () => {
    const f = await createLockFixture()
    try {
      const parent = await f.spawnWorker()
      const other = await f.spawnWorker()

      const pFd = await parent.open("lock.dat")
      const oFd = await other.open("lock.dat")
      expect(await parent.flock(pFd, LOCK_EX | LOCK_NB)).toBe(0)

      // Clone into a child record no image ever adopts (simulates a refused spawn).
      const { staged } = await f.clone(parent, pFd)

      // The parent closes its own fd while the child's clone is pending -> the lock stays held.
      expect(await parent.close(pFd)).toBe(0)
      expect(await other.flock(oFd, LOCK_EX | LOCK_NB)).toBe(EAGAIN)

      // The page rolls the child back, exiting its record and its clone -> the lock releases.
      await staged.rollback()
      expect(await other.flock(oFd, LOCK_EX | LOCK_NB)).toBe(0)
    } finally {
      await f.cleanup()
    }
  })

  test("fd_renumber replacing an open fd releases POSIX locks on that inode while keeping flock", async () => {
    const f = await createLockFixture()
    try {
      await f.filesystem.writeFile("/other.dat", new Uint8Array(16))
      const workerA = await f.spawnWorker()
      const workerB = await f.spawnWorker()

      const a1 = await workerA.open("lock.dat")
      const a2 = await workerA.open("lock.dat")
      const aOther = await workerA.open("other.dat")
      const b1 = await workerB.open("lock.dat")

      expect(await workerA.lock(a1, F_SETLK, F_WRLCK, 0, 32)).toEqual({ errno: 0 })
      expect(await workerA.flock(a1, LOCK_EX | LOCK_NB)).toBe(0)

      // Replacing a2 via fd_renumber closes a2 -> POSIX locks release, flock on a1 stays held.
      expect(await workerA.call<number>({ op: "renumber", from: aOther, to: a2 })).toBe(0)
      expect(await workerB.lock(b1, F_SETLK, F_WRLCK, 0, 32)).toEqual({ errno: 0 })
      expect(await workerB.flock(b1, LOCK_EX | LOCK_NB)).toBe(EAGAIN)
    } finally {
      await f.cleanup()
    }
  })

  test("fatal ExecutionUnwind unwinds through a blocking lock wait, nonblocking flock ignores handled signals, and guest OFD ids cannot release another OFD's lock", async () => {
    const f = await createLockFixture()
    try {
      const holderWorker = await f.spawnWorker()
      const peer = await f.spawnWorker()
      const hFd = await holderWorker.open("lock.dat")
      const pFd = await peer.open("lock.dat")
      expect(await holderWorker.flock(hFd, LOCK_EX | LOCK_NB)).toBe(0)

      // Lock ownership is the kernel's open file description; a guest-chosen OFD id names nothing.
      expect(
        await peer.call<number>({
          op: "rawFlock",
          fd: pFd,
          ofdId: `${holderWorker.identity.owner}:1`,
          operation: LOCK_UN,
        }),
      ).toBe(0)
      expect(await peer.flock(pFd, LOCK_EX | LOCK_NB)).toBe(EAGAIN)

      // Nonblocking LOCK_NB and LOCK_UN must not fail with EINTR when a handled signal is pending.
      Atomics.store(peer.interrupt, 0, 1)
      expect(await peer.flock(pFd, LOCK_EX | LOCK_NB)).toBe(EAGAIN)
      expect(await peer.flock(pFd, LOCK_UN)).toBe(0)
      Atomics.store(peer.interrupt, 0, 0)

      // Fatal ExecutionUnwind from checkActive propagates instead of returning EIO or EINTR.
      await peer.call({ op: "setFatal", fatal: true })
      expect(await peer.call<unknown>({ op: "flock", fd: pFd, operation: LOCK_EX })).toBe(
        "FATAL_UNWIND",
      )
      // The unwound wait was cancelled in the kernel: the lane serves the next call.
      await peer.call({ op: "setFatal", fatal: false })
      expect(await peer.flock(pFd, LOCK_EX | LOCK_NB)).toBe(EAGAIN)
      expect(await holderWorker.flock(hFd, LOCK_UN)).toBe(0)
      expect(await peer.flock(pFd, LOCK_EX | LOCK_NB)).toBe(0)
    } finally {
      await f.cleanup()
    }
  })

  test("inherited directory descriptor shares OFD flock identity and lifetime across workers", async () => {
    const f = await createLockFixture()
    try {
      const parent = await f.spawnWorker()
      const other = await f.spawnWorker()

      // fd 3 is the `/` preopened directory.
      expect(await parent.flock(3, LOCK_EX | LOCK_NB)).toBe(0)
      expect(await other.flock(3, LOCK_EX | LOCK_NB)).toBe(EAGAIN)

      const { child, childFd } = await f.inherit(parent, 3)

      // The child shares the same OFD, so re-locking LOCK_EX succeeds instead of EAGAIN.
      expect(await child.flock(childFd, LOCK_EX | LOCK_NB)).toBe(0)

      // The parent exits -> the child still holds the directory OFD -> the lock stays held.
      await f.kill(parent)
      expect(await other.flock(3, LOCK_EX | LOCK_NB)).toBe(EAGAIN)

      // The child closes -> the lock releases immediately.
      expect(await child.close(childFd)).toBe(0)
      expect(await other.flock(3, LOCK_EX | LOCK_NB)).toBe(0)
    } finally {
      await f.cleanup()
    }
  })

  test("F_SETLKW unlock and invalid fd_flock op do not fail with EINTR when a signal is pending", async () => {
    const f = await createLockFixture()
    try {
      const worker = await f.spawnWorker()
      const fd = await worker.open("lock.dat")
      expect(await worker.lock(fd, F_SETLK, F_WRLCK, 0, 32)).toEqual({ errno: 0 })

      Atomics.store(worker.interrupt, 0, 1)
      expect(await worker.flock(fd, 0)).toBe(EINVAL)
      expect(await worker.lock(fd, F_SETLKW, F_UNLCK, 0, 32)).toEqual({ errno: 0 })
    } finally {
      await f.cleanup()
    }
  })

  test("thread lanes of one process share POSIX locks, survive sibling thread exit, and release on explicit fd close", async () => {
    const f = await createLockFixture()
    try {
      const leaderIdentity = f.filesystem.createIdentity()
      const leader = await f.spawnWorker(f.filesystem.connect(leaderIdentity))
      const rival = await f.spawnWorker()
      const thread1Connection = f.filesystem.connectSibling(leaderIdentity)
      const thread1 = await f.spawnWorker(thread1Connection)
      const thread2 = await f.spawnWorker(f.filesystem.connectSibling(leaderIdentity))
      expect(thread1.identity.contextKey).toBe(leader.identity.contextKey)

      const leaderFd = await leader.open("lock.dat")
      const t1Fd = await thread1.open("lock.dat")
      const t2Fd = await thread2.open("lock.dat")
      const rivalFd = await rival.open("lock.dat")

      // The leader locks [0,30); thread1 does NOT conflict and extends to [0,60).
      expect(await leader.lock(leaderFd, F_SETLK, F_WRLCK, 0, 30)).toEqual({ errno: 0 })
      expect(await thread1.lock(t1Fd, F_SETLK, F_WRLCK, 0, 60)).toEqual({ errno: 0 })
      expect(await rival.lock(rivalFd, F_SETLK, F_WRLCK, 0, 60)).toEqual({ errno: EAGAIN })

      // Thread1 exits while the leader and thread2 live -> the POSIX lock MUST stay held.
      await thread1.call({ op: "threadExit" })
      await f.filesystem.detachLane(thread1Connection)
      thread1.terminate()
      await settle()
      expect(await rival.lock(rivalFd, F_SETLK, F_WRLCK, 0, 60)).toEqual({ errno: EAGAIN })

      // An explicit close of an fd for lock.dat by thread2 releases the process's POSIX locks.
      expect(await thread2.close(t2Fd)).toBe(0)
      expect(await rival.lock(rivalFd, F_SETLK, F_WRLCK, 0, 60)).toEqual({ errno: 0 })
    } finally {
      await f.cleanup()
    }
  })

  test("closing a descriptor on an unlinked file releases its POSIX and flock locks immediately", async () => {
    const f = await createLockFixture()
    try {
      await f.filesystem.writeFile("/unlinked-lock.dat", new Uint8Array(64))
      const owner = await f.spawnWorker()
      const peer = await f.spawnWorker()

      const oFd = await owner.open("unlinked-lock.dat")
      const pFd = await peer.open("unlinked-lock.dat")
      expect(await owner.lock(oFd, F_SETLK, F_WRLCK, 0, 50)).toEqual({ errno: 0 })
      expect(await owner.flock(oFd, LOCK_EX | LOCK_NB)).toBe(0)

      expect(await f.filesystem.remove("/unlinked-lock.dat")).toBe(true)
      expect(await peer.lock(pFd, F_SETLK, F_WRLCK, 0, 50)).toEqual({ errno: EAGAIN })
      expect(await peer.flock(pFd, LOCK_EX | LOCK_NB)).toBe(EAGAIN)

      // The owner stays live; its close alone must release both locks on the orphaned inode.
      expect(await owner.close(oFd)).toBe(0)
      expect(await peer.lock(pFd, F_SETLK, F_WRLCK, 0, 50)).toEqual({ errno: 0 })
      expect(await peer.flock(pFd, LOCK_EX | LOCK_NB)).toBe(0)
    } finally {
      await f.cleanup()
    }
  })

  test("unrelated descriptor transfer on the same inode does not pin a closed unexported OFD lock", async () => {
    const f = await createLockFixture()
    try {
      const workerA = await f.spawnWorker()
      const workerB = await f.spawnWorker()

      // Two separate OFDs on the SAME inode: aLocked (unexported) and aExported.
      const aLocked = await workerA.open("lock.dat")
      const aExported = await workerA.open("lock.dat")
      const bFd = await workerB.open("lock.dat")

      expect(await workerA.flock(aLocked, LOCK_EX | LOCK_NB)).toBe(0)

      // Clone the unrelated aExported into an unadopted child, so its OFD has a second holder.
      const { staged } = await f.clone(workerA, aExported)

      // Closing the unexported aLocked MUST drop its lock despite aExported's pending transfer.
      expect(await workerA.close(aLocked)).toBe(0)
      expect(await workerB.flock(bFd, LOCK_EX | LOCK_NB)).toBe(0)

      await staged.rollback()
    } finally {
      await f.cleanup()
    }
  })
})

// ---- Kernel process semantics (exec in place) ----

async function createKernelHarness() {
  const engine = new VfsEngine()
  const processTable = new FsContextTable(engine)
  await mountDefaultEphemeral(engine)
  const supervisor = new LaneSupervisor({ ownerEpoch: 1 })
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, { processTable })
  const clients: VfsGuestClient[] = []
  const spawnLane = (
    pid: number,
    options?: { readonly taskPid?: number; readonly slotTable?: SharedArrayBuffer },
  ): VfsGuestClient => {
    const caller: CallerContext = { contextKey: pid, uid: 0, gid: 0, umask: 0o022 }
    if (options?.taskPid !== undefined && !processTable.getProcess(pid)) {
      processTable.createProcess({
        context: pid,
        task: { taskPid: options.taskPid },
        caller,
      })
    }
    const lane = supervisor.admitLane()
    const channel = new MessageChannel()
    dispatcher.attachLane(lane.view, channel.port1, {
      caller,
      ...(options?.slotTable ? { slotTable: options.slotTable } : {}),
    })
    const client = new VfsGuestClient({
      laneId: lane.view.laneId,
      sab: lane.view.sab,
      ...(options?.slotTable ? { slotTable: options.slotTable } : {}),
      doorbellPort: channel.port2,
      ownerEpoch: supervisor.ownerEpoch,
      caller,
    })
    clients.push(client)
    return client
  }
  const cleanup = async () => {
    await dispatcher.close()
    for (const client of clients) client.close()
    supervisor.terminateOwner("test cleanup")
  }
  /**
   * Stage `child` as `parent`'s exec successor the way a fork child's exec does
   * (`proc/owner/spawn.ts`): same task, `FD_CLOEXEC` descriptors dropped.
   */
  const stageExec = (parent: number, child: number) =>
    processTable.stageContext({
      parentContext: parent,
      childContext: child,
      sameTask: true,
      dropCloexec: true,
      port: 0,
    })
  return { processTable, dispatcher, spawnLane, stageExec, cleanup }
}

async function errnoOf(action: Promise<unknown>): Promise<number> {
  try {
    await action
    return 0
  } catch (error) {
    if (error instanceof VfsErrnoError) return error.errno
    throw error
  }
}

test("POSIX record locks survive exec for inherited descriptors, release for CLOEXEC descriptors, and release when a failed exec exits", async () => {
  const h = await createKernelHarness()
  try {
    const image = h.spawnLane(110, { taskPid: 110 })
    const rival = h.spawnLane(220, { taskPid: 220 })
    const create = { access: "readwrite", create: true, mode: 0o644 } as const
    const keepFd = await image.open("/lock.dat", create)
    const cloexecFd = await image.open("/cloexec.dat", { ...create, cloexec: true })
    const rivalKeepFd = await rival.open("/lock.dat", { access: "readwrite" })
    const rivalCloexecFd = await rival.open("/cloexec.dat", { access: "readwrite" })
    const write = { style: "posix", type: "exclusive", start: 0n, length: 40n } as const

    await image.fcntlLock(keepFd, write)
    await image.fcntlLock(cloexecFd, write)

    // Exec: stage the successor without the FD_CLOEXEC descriptors, attach it, retire the predecessor.
    const predecessorKey = h.processTable.requireProcess(110).contextKey
    await h.stageExec(110, 111)
    const successor = h.spawnLane(111)
    h.processTable.publishProcess(111)
    await h.processTable.retireContextByKey(predecessorKey)
    // The successor holds the inherited descriptor and not the CLOEXEC one.
    expect(await errnoOf(successor.fstat(cloexecFd))).toBe(Errno.EBADF)
    expect(await errnoOf(successor.fstat(keepFd))).toBe(0)

    // The CLOEXEC descriptor's POSIX lock was released; the inherited descriptor's lock SURVIVED.
    expect(await errnoOf(rival.fcntlLock(rivalCloexecFd, write))).toBe(0)
    expect(await errnoOf(rival.fcntlLock(rivalKeepFd, write))).toBe(Errno.EAGAIN)
    expect(
      await rival.fcntlGetLock(rivalKeepFd, { style: "posix", type: "exclusive", length: 40n }),
    ).toMatchObject({ pid: 110, start: 0n, length: 40n })

    // The new image owns the lock (F_GETLK reports unlocked for itself; it can extend the range).
    expect(
      await successor.fcntlGetLock(keepFd, { style: "posix", type: "exclusive", length: 40n }),
    ).toBeUndefined()
    expect(
      await errnoOf(
        successor.fcntlLock(keepFd, { style: "posix", type: "exclusive", length: 60n }),
      ),
    ).toBe(0)

    // Closing the inherited descriptor in the post-exec image releases the lock immediately.
    await successor.closeFd(keepFd)
    expect(await errnoOf(rival.fcntlLock(rivalKeepFd, write))).toBe(0)

    // A process whose exec fails exits, and its POSIX locks drop with it.
    const probe = h.spawnLane(330)
    const probeFd = await probe.open("/lock.dat", { access: "readwrite" })
    const short = { style: "posix", type: "exclusive", start: 0n, length: 20n } as const
    expect(await errnoOf(probe.fcntlLock(probeFd, short))).toBe(Errno.EAGAIN)
    await closeProcess(h.dispatcher, 220)
    expect(await errnoOf(probe.fcntlLock(probeFd, short))).toBe(0)
  } finally {
    await h.cleanup()
  }
})

test("I5 & I14: staged exec successor shares taskPid lock ownership across context retirement and rollback preserves predecessor locks", async () => {
  const h = await createKernelHarness()
  try {
    const taskPid = 410
    const predecessor = h.spawnLane(410, { taskPid })
    const rival = h.spawnLane(520)
    const create = { access: "readwrite", create: true, mode: 0o644 } as const
    const keepFd = await predecessor.open("/exec-keep.dat", create)
    const cloexecFd = await predecessor.open("/exec-cloexec.dat", { ...create, cloexec: true })
    const rivalKeepFd = await rival.open("/exec-keep.dat", { access: "readwrite" })
    const rivalCloexecFd = await rival.open("/exec-cloexec.dat", { access: "readwrite" })
    const writeLock = { style: "posix", type: "exclusive", start: 0n, length: 40n } as const

    await predecessor.fcntlLock(keepFd, writeLock)
    await predecessor.fcntlLock(cloexecFd, writeLock)

    // Pre-commit rollback of a staged successor must drop zero taskPid locks on the predecessor.
    const aborted = await h.stageExec(410, 411)
    await h.processTable.retireContextByKey(aborted.childContextKey)
    expect(await errnoOf(rival.fcntlLock(rivalKeepFd, writeLock))).toBe(Errno.EAGAIN)
    expect(await errnoOf(rival.fcntlLock(rivalCloexecFd, writeLock))).toBe(Errno.EAGAIN)

    // Commit path: stage successor context 412 sharing taskPid=410, attach its lane, publish, and retire predecessor 410.
    const prevContextKey = h.processTable.requireProcess(410).contextKey
    await h.stageExec(410, 412)
    expect(h.processTable.requireProcess(412).taskPid).toBe(taskPid)
    const successor = h.spawnLane(412)
    h.processTable.publishProcess(412)
    await h.processTable.retireContextByKey(prevContextKey)

    // Predecessor's FD_CLOEXEC lock released; inherited lock survived under stable taskPid=410 (not context pid 412).
    expect(await errnoOf(rival.fcntlLock(rivalCloexecFd, writeLock))).toBe(0)
    expect(await errnoOf(rival.fcntlLock(rivalKeepFd, writeLock))).toBe(Errno.EAGAIN)
    expect(
      await rival.fcntlGetLock(rivalKeepFd, { style: "posix", type: "exclusive", length: 40n }),
    ).toMatchObject({ pid: taskPid, start: 0n, length: 40n })

    // Successor owns the lock as taskPid=410 (no self-conflict) and can extend it before exit releases it.
    expect(
      await successor.fcntlGetLock(keepFd, { style: "posix", type: "exclusive", length: 40n }),
    ).toBeUndefined()
    expect(
      await errnoOf(
        successor.fcntlLock(keepFd, { style: "posix", type: "exclusive", start: 0n, length: 64n }),
      ),
    ).toBe(0)

    await closeProcess(h.dispatcher, 412)
    expect(
      await errnoOf(
        rival.fcntlLock(rivalKeepFd, { style: "posix", type: "exclusive", start: 0n, length: 64n }),
      ),
    ).toBe(0)
  } finally {
    await h.cleanup()
  }
})
