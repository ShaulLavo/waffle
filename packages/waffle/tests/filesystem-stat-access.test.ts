import { afterEach, describe, expect, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { DeviceNumber, ReservedDevice, type FileStat, type FileSystem } from "../core/filesystem.js"
import {
  RIGHT_FD_READ,
  RIGHT_FD_READDIR,
  RIGHT_FD_WRITE,
  RIGHT_PATH_FILESTAT_GET,
  RIGHTS_ALL,
} from "../core/rights.js"
import { createNullDevice } from "../core/devices.js"
import { NULL_DEVICE_INODE } from "../core/synthetic-files.js"
import { Wasi } from "../core/wasi.js"
import { installLibcProfile } from "../core/wasi/libc-profile.js"
import { filetype } from "../core/wasi/filestat.js"
import { FT_CHAR, FT_FILE } from "../core/wasi/preview1-flags.js"
import { allocateTtyTable } from "../proc/tty/table.js"
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js"
import type { PathStat } from "../vfs/types.js"
import { pathStatToFileStat } from "../vfs/wasi/errno-map.js"
import { guestFunction, guestModule } from "./fixtures/publication-wasm.js"
import { createPathOpenHost } from "./fixtures/wasi-path-open-host.js"
import { TestVfs } from "./vfs-test-fs.js"

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const stop of cleanup.splice(0).toReversed()) await stop()
})

const FOLLOW = 1
const O_DIRECTORY = 2
const F_OK = 0
const X_OK = 1
const W_OK = 2
const R_OK = 4
const EACCES = 2
const EBADF = 8
const EINVAL = 28
const ENOENT = 44
const ENOSYS = 52
const ENOTDIR = 54
const EPERM = 63
const EROFS = 69
const ENOTCAPABLE = 76
const PATH = 1024
const STAT = 4096
/** The extended filestat: the Preview 1 record, four u32 words, u64 blocks and u64 rdev. */
const EXT_BYTES = 96
/** Extended filestat flag: the rdev word carries a character device's number. */
const FILESTAT_EXT_RDEV = 16
const MACHINE_ID = "0123456789abcdef0123456789abcdef"
/** The runtime's own null device: 1:3, open to everyone, on the runtime's device and inode. */
const RUNTIME_NULL = {
  filetype: FT_CHAR,
  size: 0n,
  mode: 0o666,
  rdev: DeviceNumber.NULL,
  dev: BigInt(ReservedDevice.RUNTIME),
  ino: BigInt(NULL_DEVICE_INODE),
}

const extModule = guestModule("runtime_fs", [
  { name: "fd_filestat_ext", parameters: ["i32", "i32", "i32"] },
  { name: "path_filestat_ext", parameters: ["i32", "i32", "i32", "i32", "i32", "i32"] },
  { name: "path_access", parameters: ["i32", "i32", "i32", "i32", "i32"] },
])

const legacyFdExtModule = guestModule("runtime_fs", [
  { name: "fd_filestat_get_ext", parameters: ["i32", "i32"] },
])

const legacyPathExtModule = guestModule("runtime_fs", [
  { name: "path_filestat_get_ext", parameters: ["i32", "i32", "i32", "i32", "i32"] },
])

function createExtHarness(
  fs: FileSystem,
  options: { preopens?: Record<string, string>; machineId?: string } = {},
) {
  const memory = new WebAssembly.Memory({ initial: 4 })
  const wasi = new Wasi({
    args: [],
    env: {},
    fs,
    preopens: options.preopens ?? { "/": "/" },
    ...(options.machineId !== undefined ? { machineId: options.machineId } : {}),
    stdout() {},
    stderr() {},
    sleep() {},
    namespaces: { env: { memory } },
  })
  cleanup.push(() => wasi.descriptors.dispose())
  installLibcProfile(wasi)
  const imports = wasi.imports(extModule)
  const instance = new WebAssembly.Instance(extModule, imports)
  wasi.start(instance)
  const view = () => new DataView(memory.buffer)
  const mem = () => new Uint8Array(memory.buffer)
  const writePath = (value: string) => {
    const bytes = new TextEncoder().encode(value)
    mem().set(bytes, PATH)
    return bytes.length
  }
  const readExt = () => ({
    dev: view().getBigUint64(STAT, true),
    ino: view().getBigUint64(STAT + 8, true),
    filetype: view().getUint8(STAT + 16),
    size: view().getBigUint64(STAT + 32, true),
    flags: view().getUint32(STAT + 64, true),
    mode: view().getUint32(STAT + 68, true),
    uid: view().getUint32(STAT + 72, true),
    gid: view().getUint32(STAT + 76, true),
    blocks: view().getBigUint64(STAT + 80, true),
    rdev: view().getBigUint64(STAT + 88, true),
  })
  const fdExtRaw = guestFunction(instance, "fd_filestat_ext")
  const pathExtRaw = guestFunction(instance, "path_filestat_ext")
  const pathAccessRaw = guestFunction(instance, "path_access")
  return {
    wasi,
    imports,
    memory,
    mem,
    readExt,
    fdExtRaw,
    pathExtRaw,
    pathAccessRaw,
    writePath,
    pathExt(name: string, flags = FOLLOW, dirfd = 3, bufLen = EXT_BYTES) {
      const errno = pathExtRaw(dirfd, flags, PATH, writePath(name), STAT, bufLen)
      return { errno, stat: errno === 0 ? readExt() : undefined }
    },
    fdExt(fd: number, bufLen = EXT_BYTES) {
      const errno = fdExtRaw(fd, STAT, bufLen)
      return { errno, stat: errno === 0 ? readExt() : undefined }
    },
    access(name: string, amode: number, flags = FOLLOW, dirfd = 3) {
      return pathAccessRaw(dirfd, PATH, writePath(name), amode, flags)
    },
  }
}

function syntheticPathStat(kind: PathStat["kind"], size: bigint): PathStat {
  return {
    kind,
    dev: 1n,
    ino: 42n,
    nlink: 1n,
    size,
    blocks: 8n,
    mode: 0o644,
    uid: 1000,
    gid: 1000,
    atimeNs: 0n,
    mtimeNs: 0n,
    ctimeNs: 0n,
    version: { file: "f:1", content: "c:1", metadata: "m:1", entry: "e:1" },
  }
}

test("old-profile raw Wasm importing removed *_filestat_get_ext is refused at instantiation", () => {
  const fs = new TestVfs()
  cleanup.push(() => fs.close())
  const harness = createExtHarness(fs)
  expect(() => harness.wasi.imports(legacyFdExtModule)).toThrow(/fd_filestat_get_ext/)
  expect(() => harness.wasi.imports(legacyPathExtModule)).toThrow(/path_filestat_get_ext/)
  // Direct instantiation against the live runtime_fs table throws WebAssembly.LinkError.
  const runtimeFs = harness.imports.runtime_fs!
  expect(() => new WebAssembly.Instance(legacyFdExtModule, { runtime_fs: runtimeFs })).toThrow(
    WebAssembly.LinkError,
  )
  expect(() => new WebAssembly.Instance(legacyPathExtModule, { runtime_fs: runtimeFs })).toThrow(
    WebAssembly.LinkError,
  )
})

test("fd_filestat_ext and path_filestat_ext write 96 bytes and reject any other buf_len untouched", () => {
  const fs = new TestVfs()
  cleanup.push(() => fs.close())
  fs.writeFile("/sample", new Uint8Array(12), 0o644)
  const harness = createExtHarness(fs)
  const sentinel = new Uint8Array(128).fill(0xa5)

  for (const badLen of [0, 64, 80, 88, 95, 97, -1]) {
    for (const fd of [3, 999]) {
      harness.mem().set(sentinel, STAT)
      expect(harness.fdExt(fd, badLen).errno).toBe(EINVAL)
      expect(Array.from(harness.mem().subarray(STAT, STAT + 128))).toEqual(Array.from(sentinel))

      harness.mem().set(sentinel, STAT)
      expect(harness.pathExt("sample", FOLLOW, fd, badLen).errno).toBe(EINVAL)
      expect(Array.from(harness.mem().subarray(STAT, STAT + 128))).toEqual(Array.from(sentinel))
    }
  }

  harness.mem().set(sentinel, STAT)
  const okPath = harness.pathExt("sample", FOLLOW, 3, EXT_BYTES)
  expect(okPath.errno).toBe(0)
  expect(okPath.stat).toMatchObject({ flags: 7, mode: 0o644, blocks: 8n })
  expect(Array.from(harness.mem().subarray(STAT + EXT_BYTES, STAT + 128))).toEqual(
    Array.from(sentinel.subarray(EXT_BYTES)),
  )

  harness.mem().set(sentinel, STAT)
  const okFd = harness.fdExt(3, EXT_BYTES)
  expect(okFd.errno).toBe(0)
  expect(okFd.stat).toMatchObject({ filetype: 3, flags: 7, blocks: 0n })
  expect(Array.from(harness.mem().subarray(STAT + EXT_BYTES, STAT + 128))).toEqual(
    Array.from(sentinel.subarray(EXT_BYTES)),
  )
})

describe.each(["tmpfs", "diskfs"] as const)("st_blocks parity on %s", (backend) => {
  test("regular files, directories, symlinks, and streams report exact blocks and flags", () => {
    const fs = new TestVfs({ backend })
    cleanup.push(() => fs.close())
    fs.writeFile("/empty", new Uint8Array(0), 0o644)
    fs.writeFile("/tiny", new Uint8Array(1), 0o644)
    fs.writeFile("/inline-max", new Uint8Array(256), 0o644)
    fs.writeFile("/one-page", new Uint8Array(4096), 0o644)
    fs.writeFile("/two-pages", new Uint8Array(4097), 0o644)
    fs.mkdirp("/sub", 0o755)
    const link = fs.resolve(fs.preopen("/"), "sym", false)
    if (typeof link === "number") throw new Error(`resolve errno ${link}`)
    expect(fs.symlink(link, "one-page")).toBe(0)

    const harness = createExtHarness(fs)
    for (const [name, expectedBlocks] of [
      ["empty", 0n],
      ["tiny", 8n],
      ["inline-max", 8n],
      ["one-page", 8n],
      ["two-pages", 16n],
    ] as const) {
      const res = harness.pathExt(name)
      expect(res.errno).toBe(0)
      expect(res.stat).toMatchObject({ flags: 7, blocks: expectedBlocks })
    }
    expect(harness.pathExt("sub").stat).toMatchObject({ filetype: 3, flags: 7, blocks: 0n })
    expect(harness.pathExt("sym", 0).stat).toMatchObject({ filetype: 7, flags: 7, blocks: 0n })
    // The inode-less stdout terminal leaves FILESTAT_EXT_BLOCKS unset and sets only its number.
    expect(harness.fdExt(1).stat).toMatchObject({ flags: FILESTAT_EXT_RDEV, blocks: 0n })
  })
})

test("pathStatToFileStat computes blocks 0n for device and fifo", () => {
  const deviceStat = pathStatToFileStat({ ...syntheticPathStat("device", 4096n), rdev: 0x105n })
  const fifoStat = pathStatToFileStat(syntheticPathStat("fifo", 4096n))
  const fileStat = pathStatToFileStat(syntheticPathStat("file", 4096n))
  expect(deviceStat).toMatchObject({ kind: "file", rdev: 0x105n, blocks: 0n })
  expect(filetype(deviceStat)).toBe(FT_CHAR)
  expect(fifoStat).toMatchObject({ kind: "fifo", blocks: 0n })
  expect(fileStat).toMatchObject({ kind: "file", blocks: 8n })

  const inner = new TestVfs()
  cleanup.push(() => inner.close())
  inner.writeFile("/devnode", "x")
  inner.writeFile("/fifonode", "x")
  const fifoIno = inner.stat(inner.lookupHandle("/fifonode", false)!).ino
  const wrapped: FileSystem = Object.assign(Object.create(inner) as FileSystem, {
    stat(handle: number): FileStat {
      const st = inner.stat(handle)
      if (st.ino === fifoIno) return fifoStat
      return st.kind === "file" ? deviceStat : st
    },
  })
  const harness = createExtHarness(wrapped)
  // A device is a character device, as on Linux, and carries its number.
  expect(harness.pathExt("devnode").stat).toMatchObject({
    filetype: 2,
    flags: 7 | FILESTAT_EXT_RDEV,
    blocks: 0n,
    rdev: 0x105n,
  })
  // Preview 1 has no FIFO filetype: filetype 0 with FILESTAT_EXT_FIFO (bit 3) set.
  expect(harness.pathExt("fifonode").stat).toMatchObject({ filetype: 0, flags: 15, blocks: 0n })
})

test("fd_filestat_ext reports a pipe descriptor as a FIFO, as Linux's fstat does", () => {
  const fs = new TestVfs()
  cleanup.push(() => fs.close())
  const harness = createExtHarness(fs)
  const pipe = harness.wasi.descriptors.open(
    {
      kind: "pipe",
      read: () => 0,
      write: () => 0,
      readiness: () => ({ readable: true, writable: true, hangup: false }),
    },
    RIGHTS_ALL,
    0n,
  )
  // filetype 0 with FILESTAT_EXT_FIFO (bit 3) and no inode fields, so libc reports S_IFIFO.
  expect(harness.fdExt(pipe).stat).toMatchObject({ filetype: 0, flags: 8, mode: 0, blocks: 0n })
  // A stream that is not a pipe, such as the stdout terminal here, is not a FIFO.
  expect(harness.fdExt(1).stat).toMatchObject({ flags: FILESTAT_EXT_RDEV })
})

test("every devfs device stats as a character device with its own number", () => {
  const fs = new TestVfs({ ttyTable: allocateTtyTable() })
  cleanup.push(() => fs.close())
  const harness = createExtHarness(fs)
  // devfs serves devices, the stdio and fd links and the pts directory, never a regular file, so
  // every entry that is neither a link nor a directory is a device. One without a number would
  // stat as a regular file here instead of quietly losing its type.
  const entries = fs.readdir(fs.preopen("/dev"))
  const devices = entries.filter((entry) => entry.kind !== "symlink" && entry.kind !== "directory")
  expect(devices.length).toBeGreaterThanOrEqual(7)
  const numbers = new Set<bigint>()
  for (const { name } of devices) {
    const stat = harness.pathExt(`dev/${name}`).stat
    expect([name, stat?.filetype, (stat?.flags ?? 0) & FILESTAT_EXT_RDEV]).toEqual([
      name,
      FT_CHAR,
      FILESTAT_EXT_RDEV,
    ])
    expect([name, stat!.rdev > 0n]).toEqual([name, true])
    numbers.add(stat!.rdev)
  }
  // No two devices share a number, so none can be taken for another.
  expect(numbers.size).toBe(devices.length)
})

test("the extended filestat reports each character device's Linux number, so stdout is not /dev/null", () => {
  const fs = new TestVfs({ ttyTable: allocateTtyTable() })
  cleanup.push(() => fs.close())
  fs.writeFile("/file", "x")
  const harness = createExtHarness(fs)
  const rdev = (stat: { flags: number; rdev: bigint } | undefined) =>
    stat && (stat.flags & FILESTAT_EXT_RDEV) !== 0 ? stat.rdev : undefined
  // Linux's numbers (Documentation/admin-guide/devices.txt) in the dev_t layout libc decodes.
  const linux = [
    ["null", 0x103n],
    ["zero", 0x105n],
    ["full", 0x107n],
    ["random", 0x108n],
    ["urandom", 0x109n],
    ["tty", 0x500n],
    ["ptmx", 0x502n],
  ] as const
  for (const [name, number] of linux) {
    expect([name, rdev(harness.pathExt(`dev/${name}`).stat)]).toEqual([name, number])
  }
  // GNU cmp goes quiet when stdout is the same character device as /dev/null. The page's own
  // terminal is the console, 5:1, never 1:3.
  expect(rdev(harness.fdExt(1).stat)).toBe(0x501n)
  // The null device a guest without devfs opens is still 1:3.
  const bareNull = harness.wasi.descriptors.open(createNullDevice(), RIGHTS_ALL, 0n)
  expect(rdev(harness.fdExt(bareNull).stat)).toBe(0x103n)
  // A regular file has no device number.
  expect(harness.pathExt("file").stat).toMatchObject({ rdev: 0n })
  expect(rdev(harness.pathExt("file").stat)).toBeUndefined()
})

test("stat of /dev/null with no filesystem entry reports what fstat of an opened one does", () => {
  const fs = new TestVfs()
  cleanup.push(() => fs.close())
  // Links to the null device, absolute and relative, which a followed stat resolves to it.
  const links = [
    ["absolute", "/dev/null"],
    ["relative", "dev/null"],
  ] as const
  for (const [name, target] of links) {
    const link = fs.resolve(fs.preopen("/"), name, false)
    if (typeof link === "number") throw new Error(`resolve errno ${link}`)
    expect(fs.symlink(link, target)).toBe(0)
  }
  const harness = createExtHarness(fs)
  const opened = harness.wasi.descriptors.open(createNullDevice(), RIGHTS_ALL, 0n)
  const fstat = harness.fdExt(opened)
  expect(fstat.errno).toBe(0)
  const expected = fstat.stat!
  expect(expected).toMatchObject(RUNTIME_NULL)
  expect(expected.flags & FILESTAT_EXT_RDEV).toBe(FILESTAT_EXT_RDEV)
  const spellings = [
    ["dev/null", FOLLOW],
    ["dev/null", 0],
    ["dev/./null", FOLLOW],
    ["dev/../dev/null", 0],
    ["absolute", FOLLOW],
    ["relative", FOLLOW],
  ] as const
  for (const [name, flags] of spellings) {
    const stat = harness.pathExt(name, flags)
    expect([name, flags, stat.errno]).toEqual([name, flags, 0])
    expect([name, flags, stat.stat]).toEqual([name, flags, expected])
  }
  expect(harness.pathExt("dev/null/").errno).toBe(ENOTDIR)
})

test("st_dev names each filesystem, so equal inode numbers on two filesystems are two files", () => {
  const fs = new TestVfs({ ttyTable: allocateTtyTable() })
  cleanup.push(() => fs.close())
  fs.writeFile("/file", "x")
  fs.mkdirp("/etc")
  const harness = createExtHarness(fs, { machineId: MACHINE_ID })
  const identity = (name: string) => {
    const { errno, stat } = harness.pathExt(name)
    expect([name, errno]).toEqual([name, 0])
    return { dev: stat!.dev, ino: stat!.ino }
  }
  const root = identity(".")
  const file = identity("file")
  const devfs = identity("dev")
  // The root directory and devfs's own root are both inode 1; their devices tell them apart.
  expect(devfs.ino).toBe(root.ino)
  expect(devfs.dev).not.toBe(root.dev)
  expect(root.dev).not.toBe(0n)
  expect(file.dev).toBe(root.dev)
  expect(identity("dev/null").dev).toBe(devfs.dev)
  // devfs keeps its reserved number, which a terminal's descriptor reports too.
  expect(devfs.dev).toBe(BigInt(ReservedDevice.DEVFS))
  // Files the runtime makes up share one device that no filesystem takes.
  expect(identity("etc/hosts").dev).toBe(BigInt(ReservedDevice.RUNTIME))
  expect(identity("etc/machine-id").dev).toBe(BigInt(ReservedDevice.RUNTIME))
  // A second filesystem takes a device of its own.
  const other = new TestVfs()
  cleanup.push(() => other.close())
  other.writeFile("/file", "x")
  expect(other.stat(other.lookupHandle("/file", false)!).dev).not.toBe(Number(file.dev))
})

test("an opened /dev/null and its devfs name are one inode, as on Linux", () => {
  const fs = new TestVfs({ ttyTable: allocateTtyTable() })
  cleanup.push(() => fs.close())
  const harness = createExtHarness(fs)
  const named = harness.pathExt("dev/null")
  expect(named).toMatchObject({ errno: 0, stat: { filetype: FT_CHAR, rdev: DeviceNumber.NULL } })
  expect(named.stat!.dev).toBe(harness.pathExt("dev").stat!.dev)
  // A path_open of /dev/null opens this process-local device; a duplicate shares it.
  const opened = harness.wasi.descriptors.open(createNullDevice(), RIGHTS_ALL, RIGHTS_ALL)
  const duplicate = harness.wasi.descriptors.dup(opened)
  for (const fd of [opened, duplicate]) {
    expect([fd, harness.fdExt(fd)]).toEqual([fd, named])
  }
  // Following a descriptor name reaches the open file, the same inode again.
  expect(harness.pathExt(`dev/fd/${opened}`)).toEqual(named)
})

test("an opened null device keeps the runtime's own inode when /dev/null is not a 1:3 device", () => {
  // path_open opens the null device whatever entry the name has, so only a character device
  // numbered 1:3 there can be its inode.
  const file = new TestVfs()
  cleanup.push(() => file.close())
  file.mkdirp("/dev")
  file.writeFile("/dev/null", "abc")
  // A link to itself, whose lookup fails ELOOP.
  const loop = new TestVfs()
  cleanup.push(() => loop.close())
  loop.mkdirp("/dev")
  const link = loop.resolve(loop.preopen("/"), "dev/null", false)
  if (typeof link === "number") throw new Error(`resolve errno ${link}`)
  expect(loop.symlink(link, "null")).toBe(0)
  for (const fs of [file, loop]) {
    const harness = createExtHarness(fs)
    const opened = harness.wasi.descriptors.open(createNullDevice(), RIGHTS_ALL, 0n)
    expect(harness.fdExt(opened)).toMatchObject({ errno: 0, stat: RUNTIME_NULL })
  }
  // stat reports the entry itself: here, the regular file.
  const named = createExtHarness(file).pathExt("dev/null")
  expect(named).toMatchObject({ errno: 0, stat: { filetype: FT_FILE, size: 3n } })
})

test("an opened /dev/zero reports 1:5 through its descriptor", () => {
  const fs = new TestVfs({ ttyTable: allocateTtyTable() })
  cleanup.push(() => fs.close())
  const host = createPathOpenHost(fs)
  cleanup.push(() => host.wasi.descriptors.dispose())
  installLibcProfile(host.wasi)
  const instance = new WebAssembly.Instance(extModule, host.wasi.imports(extModule))
  const opened = host.openRaw(3, "dev/zero")
  expect(opened.errno).toBe(0)
  cleanup.push(() => void host.close(opened.fd))
  expect(guestFunction(instance, "fd_filestat_ext")(opened.fd, STAT, EXT_BYTES)).toBe(0)
  const view = new DataView(host.memory.buffer)
  expect(view.getUint32(STAT + 64, true) & FILESTAT_EXT_RDEV).toBe(FILESTAT_EXT_RDEV)
  expect(view.getBigUint64(STAT + 88, true)).toBe(0x105n)
})

test("runtime_fs.path_access validates descriptors, arguments, modes, and ancestor search", () => {
  const fs = new TestVfs()
  cleanup.push(() => fs.close())
  fs.mkdirp("/open-dir", 0o755)
  fs.writeFile("/open-dir/zero", "x", 0o000)
  fs.writeFile("/open-dir/rw", "x", 0o644)
  fs.writeFile("/open-dir/exec", "x", 0o755)
  fs.mkdirp("/no-search", 0o755)
  fs.writeFile("/no-search/inside", "x", 0o755)
  fs.setMode(fs.lookupHandle("/no-search", false)!, 0o600)

  const harness = createExtHarness(fs)
  // Validation errors.
  expect(harness.access("open-dir/rw", F_OK, FOLLOW, 999)).toBe(EBADF)
  expect(harness.access("open-dir/rw", F_OK, FOLLOW, 1)).toBe(ENOTDIR)
  expect(harness.access("open-dir/rw", 8)).toBe(EINVAL)
  expect(harness.access("open-dir/rw", -1)).toBe(EINVAL)
  expect(harness.access("open-dir/rw", F_OK, 2)).toBe(EINVAL)
  expect(harness.access("missing", F_OK)).toBe(ENOENT)
  expect(harness.access("", F_OK)).toBe(ENOENT)
  expect(harness.access("/open-dir/rw", F_OK)).toBe(EPERM)

  // F_OK: succeeds on 0o000 inside searchable dir, fails under 0o600 ancestor.
  expect(harness.access("open-dir/zero", F_OK)).toBe(0)
  expect(harness.access("open-dir/zero", R_OK)).toBe(EACCES)
  expect(harness.access("open-dir/zero", W_OK)).toBe(EACCES)
  expect(harness.access("open-dir/zero", X_OK)).toBe(EACCES)
  expect(harness.access("no-search/inside", F_OK)).toBe(EACCES)

  // R_OK / W_OK / X_OK on files and directories.
  expect(harness.access("open-dir/rw", R_OK | W_OK)).toBe(0)
  expect(harness.access("open-dir/rw", X_OK)).toBe(EACCES)
  expect(harness.access("open-dir/exec", R_OK | W_OK | X_OK)).toBe(0)
  expect(harness.access("open-dir", X_OK)).toBe(0)
  expect(harness.access("no-search", X_OK)).toBe(EACCES)
  expect(harness.access("no-search", R_OK | W_OK)).toBe(0)
})

test("runtime_fs.path_access returns ENOSYS when FileSystem.access is absent", () => {
  const inner = new TestVfs()
  cleanup.push(() => inner.close())
  inner.writeFile("/file", "x")
  const withoutAccess: FileSystem = Object.assign(Object.create(inner) as FileSystem, {
    access: undefined,
  })
  const harness = createExtHarness(withoutAccess)
  expect(harness.access("file", F_OK)).toBe(ENOSYS)
})

function createPathAccessHost(fs: FileSystem) {
  const host = createPathOpenHost(fs)
  cleanup.push(() => host.wasi.descriptors.dispose())
  installLibcProfile(host.wasi)
  const instance = new WebAssembly.Instance(extModule, host.wasi.imports(extModule))
  const pathAccess = guestFunction(instance, "path_access")
  const callAccess = (dirfd: number, name: string, amode: number) => {
    const bytes = new TextEncoder().encode(name)
    new Uint8Array(host.memory.buffer).set(bytes, PATH)
    return pathAccess(dirfd, PATH, bytes.length, amode, FOLLOW)
  }
  return { host, callAccess }
}

test("runtime_fs.path_access enforces dirfd inheriting rights per resolved target kind", () => {
  const fs = new TestVfs()
  cleanup.push(() => fs.close())
  fs.mkdirp("/box/sub", 0o755)
  fs.writeFile("/box/file", "x", 0o644)
  const sym = fs.resolve(fs.preopen("/"), "box/sub-link", false)
  if (typeof sym === "number") throw new Error(`resolve errno ${sym}`)
  expect(fs.symlink(sym, "sub")).toBe(0)

  const { host, callAccess } = createPathAccessHost(fs)

  // Directory fd without RIGHT_PATH_FILESTAT_GET -> ENOTCAPABLE.
  const noStat = host.openRaw(3, "box", {
    oflags: O_DIRECTORY,
    base: RIGHTS_ALL & ~RIGHT_PATH_FILESTAT_GET,
    inheriting: RIGHTS_ALL,
  })
  expect(noStat.errno).toBe(0)
  expect(callAccess(noStat.fd, "file", F_OK)).toBe(ENOTCAPABLE)

  // Directory fd with RIGHT_FD_READDIR (not RIGHT_FD_READ): dir and symlink-to-dir R_OK pass, file fails.
  const readdirOnly = host.openRaw(3, "box", {
    oflags: O_DIRECTORY,
    base: RIGHTS_ALL,
    inheriting: RIGHT_FD_READDIR,
  })
  expect(readdirOnly.errno).toBe(0)
  expect(callAccess(readdirOnly.fd, "sub", R_OK)).toBe(0)
  expect(callAccess(readdirOnly.fd, "sub-link", R_OK)).toBe(0)
  expect(callAccess(readdirOnly.fd, "file", R_OK)).toBe(EACCES)
  expect(callAccess(readdirOnly.fd, "file", W_OK)).toBe(EACCES)

  // Directory fd with RIGHT_FD_READ (not RIGHT_FD_READDIR): file R_OK passes, dir & symlink-to-dir fail.
  const readOnly = host.openRaw(3, "box", {
    oflags: O_DIRECTORY,
    base: RIGHTS_ALL,
    inheriting: RIGHT_FD_READ,
  })
  expect(readOnly.errno).toBe(0)
  expect(callAccess(readOnly.fd, "file", R_OK)).toBe(0)
  expect(callAccess(readOnly.fd, "sub", R_OK)).toBe(EACCES)
  expect(callAccess(readOnly.fd, "sub-link", R_OK)).toBe(EACCES)
  expect(callAccess(readOnly.fd, "file", W_OK)).toBe(EACCES)

  // Directory fd with RIGHT_FD_WRITE: W_OK passes, R_OK fails.
  const writeOnly = host.openRaw(3, "box", {
    oflags: O_DIRECTORY,
    base: RIGHTS_ALL,
    inheriting: RIGHT_FD_WRITE,
  })
  expect(writeOnly.errno).toBe(0)
  expect(callAccess(writeOnly.fd, "file", W_OK)).toBe(0)
  expect(callAccess(writeOnly.fd, "file", R_OK)).toBe(EACCES)
})

test("runtime_fs.path_access returns EROFS on a read-only bind mount even without RIGHT_FD_WRITE", async () => {
  const shared = new SharedFilesystem({
    storage: "memory",
    worker: new URL("../browser/fs-worker.ts", import.meta.url),
  })
  cleanup.push(() => shared.dispose())
  await shared.ready()
  await shared.writeFile("/src/note", "hello")
  await shared.mkdirp("/ro")
  const srcRoot = await shared.root("/src")
  cleanup.push(() => srcRoot.close())
  await shared.mounts.bind(srcRoot, "/ro", { readOnly: true })

  const identity = shared.createIdentity()
  const connection = shared.connect(identity)
  const client = new VfsRuntimeClient(connection)
  cleanup.push(() => {
    client.close()
    shared.revoke(identity)
  })

  const { host, callAccess } = createPathAccessHost(client)

  expect(callAccess(3, "ro/note", F_OK)).toBe(0)
  expect(callAccess(3, "ro/note", R_OK)).toBe(0)
  expect(callAccess(3, "ro/note", W_OK)).toBe(EROFS)
  expect(callAccess(3, "ro/note", X_OK)).toBe(EACCES)

  // Even when dirfd drops RIGHT_FD_WRITE, VFS evaluates the read-only mount first -> EROFS.
  const noWrite = host.openRaw(3, "ro", {
    oflags: O_DIRECTORY,
    base: RIGHTS_ALL,
    inheriting: RIGHT_FD_READ,
  })
  expect(noWrite.errno).toBe(0)
  expect(callAccess(noWrite.fd, "note", W_OK)).toBe(EROFS)
  expect(callAccess(noWrite.fd, "note", R_OK)).toBe(0)
})

test("runtime_fs.path_access handles virtual /etc/machine-id only on real ENOENT", () => {
  const fs = new TestVfs({ machineId: MACHINE_ID })
  cleanup.push(() => fs.close())
  const harness = createExtHarness(fs)
  expect(harness.access("etc/machine-id", F_OK)).toBe(0)
  expect(harness.access("etc/machine-id", R_OK)).toBe(0)
  expect(harness.access("etc/machine-id", W_OK)).toBe(EROFS)
  expect(harness.access("etc/machine-id", X_OK)).toBe(EACCES)
  expect(harness.access("etc/machine-id/", F_OK)).toBe(ENOTDIR)

  // Physical /etc with 0o600 denies search (EACCES), not ENOENT -> no virtual fallback.
  fs.mkdirp("/etc", 0o755)
  fs.setMode(fs.lookupHandle("/etc", false)!, 0o600)
  expect(harness.access("etc/machine-id", F_OK)).toBe(EACCES)

  // Physical /etc/machine-id with 0o000 overrides virtual fallback.
  fs.setMode(fs.lookupHandle("/etc", false)!, 0o755)
  fs.writeFile("/etc/machine-id", "physical\n", 0o000)
  expect(harness.access("etc/machine-id", F_OK)).toBe(0)
  expect(harness.access("etc/machine-id", R_OK)).toBe(EACCES)

  // Without machineId, missing /etc/machine-id returns ENOENT.
  const plainFs = new TestVfs()
  cleanup.push(() => plainFs.close())
  const plainHarness = createExtHarness(plainFs)
  expect(plainHarness.access("etc/machine-id", F_OK)).toBe(ENOENT)
})

test("runtime_fs.path_access serves the synthetic /etc files on every root", () => {
  const fs = new TestVfs()
  cleanup.push(() => fs.close())
  const harness = createExtHarness(fs)
  for (const name of ["hosts", "resolv.conf", "services"]) {
    expect(harness.access(`etc/${name}`, F_OK)).toBe(0)
    expect(harness.access(`etc/${name}`, R_OK)).toBe(0)
    expect(harness.access(`etc/${name}`, W_OK)).toBe(EROFS)
    expect(harness.access(`etc/${name}`, X_OK)).toBe(EACCES)
    expect(harness.access(`etc/${name}/`, F_OK)).toBe(ENOTDIR)
  }
  expect(harness.access("etc/passwd", F_OK)).toBe(ENOENT)
  // A physical file replaces the synthetic one, permissions and all.
  fs.writeFile("/etc/hosts", "192.0.2.1 physical.test\n", 0o600)
  expect(harness.access("etc/hosts", W_OK)).toBe(0)
  expect(harness.access("etc/resolv.conf", W_OK)).toBe(EROFS)
})

test("runtime_fs.path_access respects confined non-root preopens", () => {
  const fs = new TestVfs()
  cleanup.push(() => fs.close())
  fs.mkdirp("/jail/inner", 0o755)
  fs.writeFile("/secret", "top", 0o644)
  fs.writeFile("/jail/inner/ok", "in", 0o644)
  const harness = createExtHarness(fs, { preopens: { "/jail": "/jail" } })
  expect(harness.access("inner/ok", R_OK)).toBe(0)
  expect(harness.access("../secret", F_OK)).toBe(EPERM)
})
