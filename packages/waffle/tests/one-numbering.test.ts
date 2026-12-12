import { expect, test } from "bun:test"
import { EBADF, EINVAL } from "../core/control/errno.js"
import { bindingTargets } from "../browser/worker/process-bindings.js"
import { describeResource, descriptorKernelFd } from "../core/descriptors.js"
import { FilesystemError } from "../core/filesystem.js"
import { F_SETLK, F_WRLCK } from "../core/wasi/lock-commands.js"
import { RUNTIME_FD_BASE, slotTargets } from "../core/fd-numbering.js"
import {
  RIGHTS_ALL,
  RIGHT_FD_READ,
  RIGHT_FD_READDIR,
  RIGHT_FD_WRITE,
  RIGHT_PATH_FILESTAT_GET,
  RIGHT_POLL_FD_READWRITE,
} from "../core/rights.js"
import { PipeController } from "../proc/pipes.js"
import { ProcessError, ProcessErrno } from "../proc/types.js"
import {
  createWorkerProcessTransport,
  installWorkerBindings,
  type WorkerDescriptorCodec,
} from "../proc/worker-client.js"
import { FD_FLAG_CLOEXEC } from "../vfs/fcntl-fd-flags.js"
import {
  createSiblingVfsIdentity,
  VfsRuntimeClient,
  type VfsConnection,
} from "../vfs/runtime-bridge.js"
import { FcntlFdCmd, VfsOpcode } from "../vfs/transport/lane-layout.js"
import { describeSlot, narrowSlotGrant, parkSlot } from "../vfs/transport/slot-description.js"
import { encodePathBytes } from "../core/path-bytes.js"
import { OpenAccess } from "../core/open-access.js"
import { NodeKinds } from "../core/node-kinds.js"
import {
  LOOKUP_SYMLINK_FOLLOW,
  O_CLOEXEC,
  O_CREAT,
  O_DIRECTORY,
  O_WRITE,
} from "../core/wasi/constants.js"
import { Wasi } from "../core/wasi.js"
import { createFilesystemDescriptorCodec } from "../proc/filesystem-codec.js"
import {
  createKernelLane,
  type KernelLane,
  type KernelLaneOptions,
} from "./fixtures/kernel-lane.js"
import { guestModule } from "./fixtures/publication-wasm.js"
import { connectTestVfsIdentity, createTestVfsIdentity } from "./vfs-test-fs.js"

// One descriptor numbering: the kernel allocates every slot, a guest descriptor's number is its
// kernel slot, and each lane of a process caches the process's slots, adopting one it never saw.

const WASI_EBADF = 8
const WASI_ENOTSUP = 58
const WASI_ENOTCAPABLE = 76
const PID = 4242
const IOVEC = 64
const NBYTES = 96
const FDSTAT_OUT = 128
const FD_OUT = 160
const WATCH_OUT = 168
const LOCK_OUT = 176
const PATH_PTR = 256
const DATA = 512
const WHENCE_SET = 0
const PIPE_READ_RIGHTS = RIGHT_FD_READ | RIGHT_POLL_FD_READWRITE
const PIPE_WRITE_RIGHTS = RIGHT_FD_WRITE | RIGHT_POLL_FD_READWRITE
const utf8 = new TextEncoder()
const text = new TextDecoder()

const preview1 = guestModule("wasi_snapshot_preview1", [
  {
    name: "path_open",
    parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i32"],
  },
  { name: "path_create_directory", parameters: ["i32", "i32", "i32"] },
  { name: "fd_readdir", parameters: ["i32", "i32", "i32", "i64", "i32"] },
  { name: "fd_read", parameters: ["i32", "i32", "i32", "i32"] },
  { name: "fd_write", parameters: ["i32", "i32", "i32", "i32"] },
  { name: "fd_close", parameters: ["i32"] },
  { name: "fd_renumber", parameters: ["i32", "i32"] },
  { name: "fd_fdstat_get", parameters: ["i32", "i32"] },
])

const profile = guestModule("runtime_fs", [
  {
    name: "path_open_mode",
    parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i32", "i32"],
  },
  { name: "fd_lock", parameters: ["i32", "i32", "i32", "i32", "i64", "i64", "i32"] },
  { name: "watch_open", parameters: ["i32", "i32", "i32"] },
  { name: "chdir", parameters: ["i32", "i32"] },
])

function createLane(
  connection: { readonly client: VfsConnection; dispose(): void },
  options?: KernelLaneOptions,
): KernelLane {
  return createKernelLane(connection, preview1, options)
}

/** One lane with stdio and `/` preopened at 3, and `/file` present. */
function withLane(run: (lane: KernelLane) => void, options?: KernelLaneOptions): void {
  const lane = createLane(connectTestVfsIdentity(createTestVfsIdentity()), options)
  try {
    lane.fs.writeFile("/file", utf8.encode("two lanes"))
    run(lane)
  } finally {
    lane.dispose()
  }
}

/** Lane A and its sibling lane B, two threads of one process, with `/file` present. */
function withSiblingLanes(
  run: (a: KernelLane, b: KernelLane) => void,
  options: { readonly b?: KernelLaneOptions } = {},
): void {
  const identity = createTestVfsIdentity()
  const a = createLane(connectTestVfsIdentity(identity))
  let b: KernelLane | undefined
  try {
    b = createLane(connectTestVfsIdentity(createSiblingVfsIdentity(identity)), {
      sibling: true,
      ...options.b,
    })
    a.fs.writeFile("/file", utf8.encode("two lanes"))
    run(a, b)
  } finally {
    try {
      b?.dispose()
    } finally {
      a.dispose()
    }
  }
}

function putPath(lane: KernelLane, path: string): number {
  const bytes = utf8.encode(path)
  new Uint8Array(lane.memory.buffer, PATH_PTR, bytes.byteLength).set(bytes)
  return bytes.byteLength
}

/** `path_open` relative to `dirFd`; the new descriptor's number, or the errno as a negative. */
function pathOpen(lane: KernelLane, dirFd: number, path: string, base = RIGHTS_ALL): number {
  const len = putPath(lane, path)
  const errno = lane.call("path_open", dirFd, 0, PATH_PTR, len, 0, base, 0n, 0, FD_OUT)
  if (errno !== 0) return -errno
  return new DataView(lane.memory.buffer).getUint32(FD_OUT, true)
}

function readText(lane: KernelLane, fd: number, count: number): { errno: number; text: string } {
  const view = new DataView(lane.memory.buffer)
  view.setUint32(IOVEC, DATA, true)
  view.setUint32(IOVEC + 4, count, true)
  const errno = lane.call("fd_read", fd, IOVEC, 1, NBYTES)
  const read = errno === 0 ? view.getUint32(NBYTES, true) : 0
  return { errno, text: text.decode(new Uint8Array(lane.memory.buffer, DATA, read)) }
}

function writeText(lane: KernelLane, fd: number, value: string): number {
  const bytes = utf8.encode(value)
  new Uint8Array(lane.memory.buffer, DATA, bytes.byteLength).set(bytes)
  const view = new DataView(lane.memory.buffer)
  view.setUint32(IOVEC, DATA, true)
  view.setUint32(IOVEC + 4, bytes.byteLength, true)
  return lane.call("fd_write", fd, IOVEC, 1, NBYTES)
}

/** Expect `fd` to be bound in `lane` to the kernel slot of the same number. */
function expectOwnSlot(lane: KernelLane, fd: number): void {
  expect(descriptorKernelFd(lane.wasi.descriptors.get(fd)!)).toBe(fd)
  expect(lane.fs.client.readSlot(fd)).toBeDefined()
}

/** A pipe's two ends in `lane`'s table: `[read, write]`. */
function createPipe(lane: KernelLane): readonly [number, number] {
  const pipe = new PipeController({ capacity: 64 })
  return lane.wasi.descriptors.addPipe(
    describeResource(pipe.retain(PID, "read")),
    describeResource(pipe.retain(PID, "write")),
    { readBase: PIPE_READ_RIGHTS, writeBase: PIPE_WRITE_RIGHTS },
  )
}

/** The guest client's one synchronous request path, which a test wraps to inject a race. */
interface RequestSeam {
  runSimpleSync(this: unknown, opcode: number, ...rest: unknown[]): unknown
}

/**
 * Have `narrower` drop `dropped` from slot `fd`'s grant just before `lane`'s first `opcode` request
 * reaches the kernel, after the lane's own cached check passed. The returned function restores
 * the lane's client and reports whether the narrowing ran.
 */
function dropBeforeRequest(
  narrower: KernelLane,
  lane: KernelLane,
  opcode: number,
  fd: number,
  dropped: bigint,
): () => boolean {
  // Every synchronous request, lock and cwd calls included, leaves through `runSimpleSync`.
  const client = lane.fs.client as unknown as RequestSeam
  const run = client.runSimpleSync
  let narrowed = false
  client.runSimpleSync = function (this: unknown, op, ...rest) {
    if (op === opcode && !narrowed) {
      narrowed = true
      const { grant } = describeSlot(narrower.fs.client, fd)
      narrowSlotGrant(narrower.fs.client, fd, grant.base & ~dropped, grant.inheriting)
    }
    return run.call(this, op, ...rest)
  }
  return () => {
    client.runSimpleSync = run
    return narrowed
  }
}

test("a sibling sees close-on-exec at path_open_mode installation without a second flag call", () => {
  const requests: number[] = []
  withSiblingLanes(
    (a, b) => {
      const open = (path: string, oflags = 0, rights = RIGHT_FD_READ) => {
        requests.length = 0
        const errno = b.profileCall(
          "path_open_mode",
          3,
          LOOKUP_SYMLINK_FOLLOW,
          PATH_PTR,
          putPath(b, path),
          oflags,
          rights,
          0n,
          0,
          0o640,
          FD_OUT,
        )
        expect([path, errno]).toEqual([path, 0])
        expect(requests).not.toContain(VfsOpcode.FCNTL_FD)
        const fd = new DataView(b.memory.buffer).getUint32(FD_OUT, true)
        const expected = (oflags & O_CLOEXEC) !== 0
        expect(a.fs.client.readSlot(fd)?.cloexec).toBe(expected)
        expect(a.wasi.descriptors.closeOnExec(fd)).toBe(expected)
        expect(b.wasi.descriptors.closeOnExec(fd)).toBe(expected)
        return fd
      }
      const original = open("file")
      const marked = open("file", O_CLOEXEC)
      open("created", O_CLOEXEC | O_CREAT | O_WRITE, RIGHT_FD_WRITE)
      open("file", O_CLOEXEC | O_WRITE, RIGHT_FD_WRITE)
      open(".", O_CLOEXEC | O_DIRECTORY, RIGHT_FD_READDIR)
      open("dev/null", O_CLOEXEC)
      open("etc/hosts", O_CLOEXEC)
      open(`dev/fd/${original}`, O_CLOEXEC)
      open(`dev/fd/${marked}`)
      expect(a.wasi.descriptors.closeOnExec(original)).toBe(false)
      expect(a.wasi.descriptors.closeOnExec(marked)).toBe(true)
      expect(a.wasi.descriptors.setCloexec(marked, false)).toBe(0)
      expect(b.wasi.descriptors.closeOnExec(marked)).toBe(false)
    },
    { b: { profile, onRequest: (op) => requests.push(op) } },
  )
})

test("a descriptor's number is its kernel slot for open, dup, F_DUPFD, dup2, renumber and pipe", () => {
  withLane((lane) => {
    const table = lane.wasi.descriptors
    const opened = pathOpen(lane, 3, "file")
    expect(opened).toBe(4)
    expectOwnSlot(lane, opened)

    const dup = table.dup(opened)
    expect(dup).toBe(5)
    expectOwnSlot(lane, dup)
    expect(table.dupFrom(opened, 20, false)).toBe(20)
    expectOwnSlot(lane, 20)
    expect(table.dupTo(opened, 30, false)).toBe(30)
    expectOwnSlot(lane, 30)

    // fd_renumber moves the slot: the source number is free in the kernel too.
    expect(lane.call("fd_renumber", dup, 30)).toBe(0)
    expectOwnSlot(lane, 30)
    expect(lane.fs.client.readSlot(dup)).toBeUndefined()

    const [read, write] = createPipe(lane)
    expect([read, write]).toEqual([5, 6])
    expectOwnSlot(lane, read)
    expectOwnSlot(lane, write)
  })
})

test("the runtime shares the guest's root preopen until the guest closes it, then reopens in the band", () => {
  withLane((lane) => {
    // One slot serves both: the guest's preopen is the runtime's cached root.
    expect(lane.fs.kernelFd(lane.fs.preopen("/"))).toBe(3)
    expect(pathOpen(lane, 3, "file")).toBe(4)

    // The guest's close frees the number; the runtime's next use of `/` takes a band slot.
    expect(lane.call("fd_close", 3)).toBe(0)
    expect(lane.fs.client.readSlot(3)).toBeUndefined()
    const root = lane.fs.preopen("/")
    expect(lane.fs.kernelFd(root)).toBe(RUNTIME_FD_BASE)
    expect(lane.fs.isRootDirectory!(root)).toBe(true)
    const getfd = () => lane.fs.client.fcntlFdSync(RUNTIME_FD_BASE, FcntlFdCmd.F_GETFD)
    expect(getfd()).toBe(BigInt(FD_FLAG_CLOEXEC))

    // No guest call reaches the band, and the guest's next open takes the freed number.
    expect(lane.wasi.descriptors.get(RUNTIME_FD_BASE)).toBeUndefined()
    expect(lane.call("fd_close", RUNTIME_FD_BASE)).toBe(WASI_EBADF)
    expect(lane.call("fd_renumber", 4, RUNTIME_FD_BASE)).toBe(WASI_EBADF)
    expect(getfd()).toBe(BigInt(FD_FLAG_CLOEXEC))
    expect(lane.fs.client.openSync(encodePathBytes("/file"), { access: "read" })).toBe(3)
  })
})

test("parking a slot frees its number while the parked slot keeps its open file", () => {
  withLane((lane) => {
    const client = lane.fs.client
    const fd = client.openSync(encodePathBytes("/file"), { access: "read" })
    const parked = parkSlot(client, fd, 0)
    expect(parked.fd).toBeGreaterThanOrEqual(RUNTIME_FD_BASE)
    expect(client.readSlot(fd)).toBeUndefined()

    // The freed number is the next lowest-free slot, and the parked slot still reads its file.
    const reopened = client.openSync(encodePathBytes("/file"), { access: "read" })
    expect(reopened).toBe(fd)
    const buffer = new Uint8Array(3)
    expect(client.readvSync(parked.fd, [buffer], 0n)).toBe(3)
    expect(text.decode(buffer)).toBe("two")
    client.closeFdSync(parked.fd)
    client.closeFdSync(reopened)
  })
})

test("the kernel never allocates the host-call number, to any lane of the process", () => {
  const hostCallFd = 6
  withSiblingLanes(
    (a, b) => {
      const path = encodePathBytes("/file")
      const fromA = Array.from({ length: 4 }, () => a.fs.client.openSync(path, { access: "read" }))
      expect(fromA).toEqual([4, 5, 7, 8])
      expect(b.fs.client.openSync(path, { access: "read" })).toBe(9)
      expect(b.wasi.descriptors.dupFrom(4, hostCallFd, false)).toBe(10)
    },
    { b: { hostCallFd } },
  )
})

test("T-I1: B adopts a pipe A created at the same numbers; without the endpoint relay its I/O fails ENOTSUP, and dup and close work", () => {
  withSiblingLanes((a, b) => {
    const [read, write] = createPipe(a)
    expect(b.wasi.descriptors.peek(read)).toBeUndefined()
    expect(readText(b, read, 1).errno).toBe(WASI_ENOTSUP)
    expect(descriptorKernelFd(b.wasi.descriptors.peek(read)!)).toBe(read)
    expect(writeText(b, write, "x")).toBe(WASI_ENOTSUP)
    expect(b.call("fd_fdstat_get", read, FDSTAT_OUT)).toBe(0)

    const dup = b.wasi.descriptors.dup(read)
    expectOwnSlot(b, dup)
    expect(b.call("fd_close", dup)).toBe(0)
    expect(a.fs.client.readSlot(dup)).toBeUndefined()

    // A's ends are untouched.
    expect(writeText(a, write, "ok")).toBe(0)
    expect(readText(a, read, 2)).toEqual({ errno: 0, text: "ok" })
  })
})

test("T-I1: an eviction in B never closes A's slot, and a new incarnation rebinds B once", () => {
  withSiblingLanes((a, b) => {
    a.fs.writeFile("/other", utf8.encode("other"))
    const fd = pathOpen(a, 3, "file")
    expect(readText(b, fd, 3)).toEqual({ errno: 0, text: "two" })

    // A closes the descriptor and opens another file at the same number.
    expect(a.call("fd_close", fd)).toBe(0)
    expect(pathOpen(a, 3, "other")).toBe(fd)
    const incarnation = a.fs.client.readSlot(fd)!.slotIncarnation

    // B's cached binding is stale: B evicts it and binds the new slot at the same number.
    expect(readText(b, fd, 5)).toEqual({ errno: 0, text: "other" })
    expect(a.fs.client.readSlot(fd)!.slotIncarnation).toBe(incarnation)
    expect(a.call("fd_fdstat_get", fd, FDSTAT_OUT)).toBe(0)

    // Once A closes it, B's next use finds no slot.
    expect(a.call("fd_close", fd)).toBe(0)
    expect(readText(b, fd, 1).errno).toBe(WASI_EBADF)
  })
})

/** One complete single-letter name and part of the next header, as a small libc buffer sees it. */
function readScanEntry(lane: KernelLane, fd: number, cookie: bigint, expected: string): bigint {
  const header = 24
  const dots = cookie === 0n ? header * 2 + 3 : 0
  const complete = dots + header + 1
  const view = new DataView(lane.memory.buffer)
  expect(lane.call("fd_readdir", fd, DATA, complete + 1, cookie, NBYTES)).toBe(0)
  expect(view.getUint32(NBYTES, true)).toBeGreaterThanOrEqual(complete)
  expect(view.getUint32(DATA + dots + 16, true)).toBe(1)
  expect(String.fromCharCode(view.getUint8(DATA + dots + header))).toBe(expected)
  return view.getBigUint64(DATA + dots, true)
}

test("fd_readdir resumes on a directory that reuses a slot closed by a sibling", () => {
  withSiblingLanes((a, b) => {
    expect(a.call("path_create_directory", 3, PATH_PTR, putPath(a, "scan"))).toBe(0)
    for (const name of ["b", "c", "d"]) a.fs.writeFile(`/scan/${name}`, new Uint8Array())
    const fd = pathOpen(a, 3, "scan", RIGHT_FD_READDIR | RIGHT_PATH_FILESTAT_GET)
    expect(fd).toBe(4)
    const old = a.wasi.descriptors.get(fd)?.resource
    if (old?.kind !== NodeKinds.DIRECTORY) throw new Error("expected a directory")
    const stale = readScanEntry(a, fd, 0n, "b")

    // A still caches the old binding when the kernel gives it the same number again.
    expect(b.call("fd_close", fd)).toBe(0)
    expect(pathOpen(a, 3, "scan", RIGHT_FD_READDIR | RIGHT_PATH_FILESTAT_GET)).toBe(fd)
    expect(a.fs.descriptorControl.inspectHandle(old.handle)).toBeUndefined()
    expect(a.call("fd_readdir", fd, DATA, 64, stale, NBYTES)).toBe(EINVAL)
    const first = readScanEntry(a, fd, 0n, "b")
    const second = readScanEntry(a, fd, first, "c")

    // Moving the descriptor preserves the scan, even if a new name sorts before its cookie.
    const target = pathOpen(a, 3, "file")
    expect(target).toBe(5)
    expect(a.call("fd_renumber", fd, target)).toBe(0)
    b.fs.writeFile("/scan/a", new Uint8Array())
    const last = readScanEntry(a, target, second, "d")
    expect(a.call("fd_readdir", target, DATA, 64, last, NBYTES)).toBe(0)
    expect(new DataView(a.memory.buffer).getUint32(NBYTES, true)).toBe(0)
    expect(a.call("fd_close", target)).toBe(0)
  })
})

test("the kernel refuses fd_lock when A drops the write right just before B's lock request", () => {
  withSiblingLanes(
    (a, b) => {
      const fd = pathOpen(a, 3, "file")
      expect(b.wasi.descriptors.get(fd)).toBeDefined()
      const restore = dropBeforeRequest(a, b, VfsOpcode.FCNTL_LOCK, fd, RIGHT_FD_WRITE)
      const lock = () =>
        b.profileCall("fd_lock", fd, F_SETLK, F_WRLCK, WHENCE_SET, 0n, 1n, LOCK_OUT)
      expect(lock()).toBe(WASI_ENOTCAPABLE)
      expect(restore()).toBe(true)
    },
    { b: { profile } },
  )
})

test("the kernel refuses watch_open when A drops fd_readdir just before B's WATCH_OPEN", () => {
  withSiblingLanes(
    (a, b) => {
      expect(b.wasi.descriptors.get(3)).toBeDefined()
      const restore = dropBeforeRequest(a, b, VfsOpcode.WATCH_OPEN, 3, RIGHT_FD_READDIR)
      expect(b.profileCall("watch_open", 3, 0, WATCH_OUT)).toBe(WASI_ENOTCAPABLE)
      expect(restore()).toBe(true)
    },
    { b: { profile } },
  )
})

test("the kernel refuses chdir when A drops the root's path_filestat_get just before B's CHDIR", () => {
  withLane(
    (b) => {
      const len = putPath(b, "/")
      const restore = dropBeforeRequest(b, b, VfsOpcode.CHDIR, 3, RIGHT_PATH_FILESTAT_GET)
      expect(b.profileCall("chdir", PATH_PTR, len)).toBe(WASI_ENOTCAPABLE)
      expect(restore()).toBe(true)
    },
    { profile },
  )
})

test("a kernel-backed process numbers descriptors below the kernel's limit, and dup2 or a binding above it fails EBADF", () => {
  withLane((lane) => {
    const table = lane.wasi.descriptors
    expect(table.highestDescriptor).toBe(RUNTIME_FD_BASE - 1)
    const opened = pathOpen(lane, 3, "file")
    expect(table.dupTo(opened, 10000, false)).toBe(-EBADF)
    expect(table.dupTo(opened, RUNTIME_FD_BASE, false)).toBe(-EBADF)
    expect(table.dupTo(opened, RUNTIME_FD_BASE - 1, false)).toBe(RUNTIME_FD_BASE - 1)
    expectOwnSlot(lane, RUNTIME_FD_BASE - 1)

    const transport = createWorkerProcessTransport()
    transport.resources.push({})
    transport.bindings.push({
      fd: RUNTIME_FD_BASE,
      reference: 0,
      rightsBase: RIGHTS_ALL,
      rightsInheriting: RIGHTS_ALL,
    })
    let imported = 0
    const codec: WorkerDescriptorCodec = {
      export() {
        throw new Error("unused")
      },
      discard() {},
      import() {
        imported++
        throw new Error("unused")
      },
    }
    let failure: unknown
    try {
      installWorkerBindings(transport, table, codec)
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(ProcessError)
    expect((failure as ProcessError).errno).toBe(ProcessErrno.BADF)
    expect((failure as ProcessError).message).toContain("above the per-process limit")
    expect(imported).toBe(0)
  })
})

/**
 * A child whose staged spawn cloned the parent's fd 3 at the parent's number, with `/` preopened
 * by the runtime above it, at fd 4 (`reservedFds` keeps further numbers out).
 */
function withStagedCloneAt3(
  reservedFds: readonly number[],
  run: (fs: VfsRuntimeClient, wasi: Wasi) => void,
): void {
  const connection = connectTestVfsIdentity(createTestVfsIdentity())
  const fs = new VfsRuntimeClient(connection.client)
  let wasi: Wasi | undefined
  try {
    fs.writeFile("/file", utf8.encode("staged"))
    const opened = fs.client.openSync(encodePathBytes("/file"), { access: OpenAccess.READ })
    expect(fs.client.dup2Sync(opened, 3)).toBe(3)
    fs.client.closeFdSync(opened)
    wasi = new Wasi({
      args: [],
      env: {},
      fs,
      preopens: { "/": "/" },
      reservedFds: Array.from(reservedFds),
      stdout() {},
      stderr() {},
      sleep() {},
    })
    expect(wasi.descriptors.get(4)?.preopen).toBe("/")
    run(fs, wasi)
  } finally {
    try {
      wasi?.descriptors.dispose()
    } finally {
      fs.dispose()
      connection.dispose()
    }
  }
}

test("a preopen never sits above the number a staged clone leaves when its binding moves it", () => {
  withStagedCloneAt3([1], (fs, wasi) => {
    // The child's binding puts the clone's description at its fd 1.
    const transport = createWorkerProcessTransport()
    transport.resources.push({ kind: "filesystem", resource: NodeKinds.FILE, kernelFd: 3 })
    transport.bindings.push({
      fd: 1,
      reference: 0,
      rightsBase: RIGHTS_ALL,
      rightsInheriting: RIGHTS_ALL,
    })
    installWorkerBindings(transport, wasi.descriptors, createFilesystemDescriptorCodec(fs))

    // libc discovers preopens upward from fd 3 and stops at the first number that is not open.
    let fd = 3
    while (wasi.descriptors.get(fd) && wasi.descriptors.get(fd)?.preopen === undefined) fd++
    expect(wasi.descriptors.get(fd)?.preopen).toBe("/")
    expect(fs.client.readSlot(1)).toBeDefined()
  })
})

test("a preopen whose move down to a free number is refused fails the binding install", () => {
  withStagedCloneAt3([], (fs, wasi) => {
    fs.client.closeFdSync(3)
    const moves: (readonly [number, number])[] = []
    const control = fs.descriptorControl
    wasi.descriptors.attachKernelControl({
      ...control,
      placeHandle: (handle, target, options) => {
        if (!options.move) return control.placeHandle(handle, target, options)
        moves.push([control.inspectHandle(handle)!.kernelFd!, target])
        return -EBADF
      },
    })
    const install = () =>
      installWorkerBindings(
        createWorkerProcessTransport(),
        wasi.descriptors,
        createFilesystemDescriptorCodec(fs),
      )
    expect(install).toThrow("preopen 4 could not move to free descriptor 3")
    expect(moves).toEqual([[4, 3]])
  })
})

test("no binding of any kind may target the executor's host-call number", () => {
  const hostCallFd = 5
  const file = { bindings: [{ fd: 3 }, { fd: hostCallFd }] }
  const socket = { sockets: [{ fd: hostCallFd }] }
  expect(() => bindingTargets(file, undefined, hostCallFd)).toThrow(
    "descriptor collides with executor.hostCallFd",
  )
  expect(() => bindingTargets(undefined, socket, hostCallFd)).toThrow(
    "socket descriptor collides with executor.hostCallFd",
  )
  expect(bindingTargets({ bindings: [{ fd: 3 }, { fd: 4 }] }, undefined, hostCallFd)).toEqual([
    3, 4,
  ])
})

test("a spawn clones each kernel description to the first binding that names it, and refuses one no binding names", () => {
  const bindings = [
    { fd: 9, reference: 0 },
    { fd: 2, reference: 1 },
    { fd: 7, reference: 0 },
  ]
  expect(slotTargets(bindings, [0, 1])).toEqual([9, 2])
  let failure: unknown
  try {
    slotTargets(bindings, [0, 2])
  } catch (error) {
    failure = error
  }
  expect(failure).toBeInstanceOf(FilesystemError)
  expect((failure as FilesystemError).errno).toBe(EINVAL)
})
