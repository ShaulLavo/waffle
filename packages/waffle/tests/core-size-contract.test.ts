import { expect, spyOn, test } from "bun:test"
import { DescriptorTable, type Resource, type Stream } from "../core/descriptors.js"
import { EINVAL, EISDIR, ESPIPE } from "../core/control/errno.js"
import { FilesystemError } from "../core/filesystem.js"
import { Wasi } from "../core/wasi.js"
import { TestVfs as MemFS } from "./vfs-test-fs.js"
import { guestFunction, guestModule } from "./fixtures/publication-wasm.js"

const allRights = (1n << 29n) - 1n
const encoder = new TextEncoder()
const module = guestModule("wasi_snapshot_preview1", [
  { name: "fd_read", parameters: ["i32", "i32", "i32", "i32"] },
  { name: "fd_write", parameters: ["i32", "i32", "i32", "i32"] },
  { name: "fd_pread", parameters: ["i32", "i32", "i32", "i64", "i32"] },
  { name: "fd_pwrite", parameters: ["i32", "i32", "i32", "i64", "i32"] },
  { name: "fd_sync", parameters: ["i32"] },
  { name: "fd_datasync", parameters: ["i32"] },
  { name: "fd_advise", parameters: ["i32"] },
  { name: "fd_allocate", parameters: ["i32", "i64", "i64"] },
  { name: "fd_fdstat_set_flags", parameters: ["i32", "i32"] },
  { name: "fd_filestat_get", parameters: ["i32", "i32"] },
  { name: "fd_filestat_set_size", parameters: ["i32", "i64"] },
  { name: "fd_filestat_set_times", parameters: ["i32", "i64", "i64", "i32"] },
  { name: "fd_readdir", parameters: ["i32", "i32", "i32", "i64", "i32"] },
  { name: "fd_tell", parameters: ["i32", "i32"] },
  { name: "fd_fdstat_set_rights", parameters: ["i32", "i64", "i64"] },
  {
    name: "path_open",
    parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i32"],
  },
])

function fixture() {
  const memory = new WebAssembly.Memory({ initial: 4 })
  const fs = new MemFS()
  fs.writeFile("/data", encoder.encode("abcdef"))
  const traces: string[] = []
  const diagnostics: string[] = []
  const wasi = new Wasi({
    args: [],
    env: {},
    fs,
    preopens: { "/": "/" },
    namespaces: { env: { memory } },
    stdout() {},
    stderr() {},
    sleep() {},
    trace: (line) => traces.push(line),
    diagnostic: (bytes) => diagnostics.push(new TextDecoder().decode(bytes)),
  })
  const instance = new WebAssembly.Instance(module, wasi.imports(module))
  wasi.start(instance)
  const call = (name: string, ...args: (number | bigint)[]) =>
    guestFunction(instance, name)(...args)
  const view = () => new DataView(memory.buffer)
  const bytes = () => new Uint8Array(memory.buffer)
  bytes().set(encoder.encode("data"), 1024)
  expect(call("path_open", 3, 0, 1024, 4, 0, allRights, 0n, 0, 128)).toBe(0)
  const fd = view().getUint32(128, true)
  const file = wasi.descriptors.get(fd)?.resource
  if (file?.kind !== "file") throw new Error("missing fixture file")
  view().setUint32(256, 4096, true)
  view().setUint32(260, 2, true)
  const transfer = (name: string, target = fd, offset = 0n, out = 128, iovs = 256, count = 1) =>
    name === "fd_pread" || name === "fd_pwrite"
      ? call(name, target, iovs, count, offset, out)
      : call(name, target, iovs, count, out)
  traces.length = 0
  return { fs, wasi, fd, file, call, view, bytes, transfer, traces, diagnostics }
}

type Fixture = ReturnType<typeof fixture>
function using(run: (f: Fixture) => void): void {
  const f = fixture()
  try {
    run(f)
  } finally {
    f.wasi.descriptors.dispose()
  }
}

const transfers = ["fd_read", "fd_write", "fd_pread", "fd_pwrite"]
for (const name of transfers) {
  test(`${name} preserves missing-fd, rights and directory errno precedence`, () => {
    using((f) => {
      expect(f.transfer(name, 999, -1n, -1, -1)).toBe(8)
      const descriptor = f.wasi.descriptors.get(f.fd)!
      descriptor.rightsBase = 0n
      expect(f.transfer(name, f.fd, -1n, -1, -1)).toBe(76)
      const directory = f.wasi.descriptors.get(3)!
      directory.rightsBase = 0n
      expect(f.transfer(name, 3, -1n, -1, -1)).toBe(76)
      directory.rightsBase = allRights
      // A positioned transfer checks for a negative offset before the descriptor's kind.
      const positioned = name === "fd_pread" || name === "fd_pwrite"
      expect(f.transfer(name, 3, -1n, -1, -1)).toBe(positioned ? EINVAL : EISDIR)
      expect(f.transfer(name, 3, 0n, -1, -1)).toBe(EISDIR)
      expect(f.traces).toHaveLength(5)
      expect(f.diagnostics).toEqual([])
    })
  })
}

test("positioned transfers require seek rights and check a negative offset before rejecting streams", () => {
  using((f) => {
    const descriptor = f.wasi.descriptors.get(f.fd)!
    descriptor.rightsBase = allRights & ~4n
    for (const name of ["fd_pread", "fd_pwrite"]) {
      expect(f.transfer(name, f.fd, -1n, -1, -1)).toBe(76)
      expect(f.transfer(name, 0, -1n, -1, -1)).toBe(76)
    }
    f.wasi.descriptors.get(0)!.rightsBase = allRights
    for (const name of ["fd_pread", "fd_pwrite"]) {
      expect(f.transfer(name, 0, -1n, -1, -1)).toBe(EINVAL)
      expect(f.transfer(name, 0, 0n, -1, -1)).toBe(ESPIPE)
    }
    descriptor.rightsBase = allRights
    expect(f.transfer("fd_pread", f.fd, -1n, -1, -1)).toBe(28)
    expect(f.transfer("fd_pwrite", f.fd, -1n, -1, -1)).toBe(28)
  })
})

test("positioned reads and writes leave the offset and append selection independent", () => {
  using((f) => {
    f.fs.seek(f.file.handle, 3n, "set")
    expect(f.fs.setFileFlags(f.file.handle, 1)).toBe(0)
    f.file.append = true
    expect(f.transfer("fd_pread", f.fd, 1n)).toBe(0)
    expect(f.view().getUint32(128, true)).toBe(2)
    expect(new TextDecoder().decode(f.bytes().slice(4096, 4098))).toBe("bc")
    expect(f.fs.seek(f.file.handle, 0n, "current")).toBe(3n)
    f.bytes().set(encoder.encode("XY"), 4096)
    expect(f.transfer("fd_pwrite", f.fd, 1n)).toBe(0)
    expect(f.fs.seek(f.file.handle, 0n, "current")).toBe(3n)
    expect(f.transfer("fd_write")).toBe(0)
    expect(f.fs.seek(f.file.handle, 0n, "current")).toBe(8n)
    expect(new TextDecoder().decode(f.fs.readFile("/data"))).toBe("aXYdefXY")
    f.fs.seek(f.file.handle, 3n, "set")
    expect(f.transfer("fd_read")).toBe(0)
    expect(f.fs.seek(f.file.handle, 0n, "current")).toBe(5n)
    expect(new TextDecoder().decode(f.bytes().slice(4096, 4098))).toBe("de")
  })
})

test("zero-count file writes skip invalid iovecs but still write the result count", () => {
  using((f) => {
    for (const name of ["fd_write", "fd_pwrite"]) {
      f.view().setUint32(128, 0xabcdef, true)
      expect(f.transfer(name, f.fd, 0n, 128, -1, 0)).toBe(0)
      expect(f.view().getUint32(128, true)).toBe(0)
      expect(f.transfer(name, f.fd, 0n, 128, -1, 1)).toBe(29)
    }
    expect(f.fs.seek(f.file.handle, 0n, "current")).toBe(0n)
    expect(new TextDecoder().decode(f.fs.readFile("/data"))).toBe("abcdef")
  })
})

function stream(read: Stream["read"], write: Stream["write"]): Stream {
  return {
    kind: "pipe",
    read,
    write,
    readiness: () => ({ readable: true, writable: true, hangup: false }),
  }
}
function openStream(f: Fixture, resource: Resource): number {
  return f.wasi.descriptors.open(resource, allRights, 0n)
}

test("sequential stream counts and errors preserve output and preview1 dispatch", () => {
  using((f) => {
    const fd = openStream(
      f,
      stream(
        (chunks) => {
          expect(chunks).toHaveLength(1)
          expect(chunks[0]?.length).toBe(2)
          chunks[0]?.set([65])
          return 1
        },
        () => -6,
      ),
    )
    expect(f.transfer("fd_read", fd)).toBe(0)
    expect(f.view().getUint32(128, true)).toBe(1)
    expect(f.bytes()[4096]).toBe(65)
    f.view().setUint32(128, 0xabcdef, true)
    expect(f.transfer("fd_write", fd)).toBe(6)
    expect(f.view().getUint32(128, true)).toBe(0xabcdef)
    expect(f.traces).toHaveLength(2)
    expect(f.diagnostics).toEqual([])
  })
})

test("transfer exceptions keep filesystem errno and unknown diagnostic tracing distinct", () => {
  using((f) => {
    const fd = openStream(
      f,
      stream(
        () => {
          throw new FilesystemError(2)
        },
        () => {
          throw new Error("fixture write")
        },
      ),
    )
    expect(f.transfer("fd_read", fd)).toBe(2)
    expect(f.transfer("fd_write", fd)).toBe(29)
    expect(f.traces).toEqual([])
    expect(f.diagnostics).toHaveLength(1)
    expect(f.diagnostics[0]).toContain("fd_write failed: Error: fixture write")
  })
})

test("ordinary output faults still occur after I/O, unlike reopen validation", () => {
  using((f) => {
    f.bytes().set(encoder.encode("XY"), 4096)
    expect(f.transfer("fd_write", f.fd, 0n, f.bytes().length - 1)).toBe(29)
    expect(f.fs.seek(f.file.handle, 0n, "current")).toBe(2n)
    expect(new TextDecoder().decode(f.fs.readFile("/data"))).toBe("XYcdef")
    expect(f.traces).toEqual([])
    expect(f.diagnostics).toHaveLength(1)
  })
})

for (const fixed of [false, true]) {
  test(`${fixed ? "openAt" : "open"} shares default stream release only until the last close`, () => {
    const table = new DescriptorTable()
    let released = 0
    const resource = stream(
      () => 0,
      () => 0,
    )
    resource.close = () => released++
    const fd = fixed ? table.openAt(9, resource, 7n, 3n) : table.open(resource, 7n, 3n)
    try {
      const duplicate = table.dup(fd)
      expect(table.get(fd)?.resource).toBe(resource)
      expect(table.get(duplicate)?.description).toBe(table.get(fd)?.description)
      expect(table.close(fd)).toBe(true)
      expect(released).toBe(0)
      resource.close = () => {
        released += 10
      }
      expect(table.close(duplicate)).toBe(true)
      expect(released).toBe(10)
    } finally {
      table.dispose()
    }
  })

  test(`${fixed ? "openAt" : "open"} preserves explicit release, binding rights and preopen`, () => {
    const table = new DescriptorTable()
    let released = 0
    const resource = stream(
      () => 0,
      () => 0,
    )
    resource.close = () => {
      throw new Error("explicit release must win")
    }
    const release = () => released++
    const fd = fixed
      ? table.openAt(9, resource, 7n, 3n, release, "/fixture")
      : table.open(resource, 7n, 3n, release, "/fixture")
    try {
      expect(fd).toBe(fixed ? 9 : 0)
      expect(table.get(fd)).toMatchObject({
        rightsBase: 7n,
        rightsInheriting: 3n,
        preopen: "/fixture",
      })
      expect(table.close(fd)).toBe(true)
      expect(released).toBe(1)
    } finally {
      table.dispose()
    }
  })
}

const descriptorOperations: readonly { name: string; args: (number | bigint)[] }[] = [
  { name: "fd_advise", args: [] },
  { name: "fd_allocate", args: [-1n, -1n] },
  { name: "fd_datasync", args: [] },
  { name: "fd_sync", args: [] },
  { name: "fd_fdstat_set_flags", args: [32] },
  { name: "fd_filestat_get", args: [-1] },
  { name: "fd_filestat_set_size", args: [-1n] },
  { name: "fd_filestat_set_times", args: [0n, -1n, 0] },
  { name: "fd_readdir", args: [-1, 0, 0n, -1] },
  { name: "fd_tell", args: [-1] },
]
for (const { name, args } of descriptorOperations) {
  test(`${name} admits the descriptor and rights before operation arguments`, () => {
    using((f) => {
      expect(f.call(name, 999, ...args)).toBe(8)
      f.wasi.descriptors.get(f.fd)!.rightsBase = 0n
      expect(f.call(name, f.fd, ...args)).toBe(76)
      f.wasi.descriptors.get(3)!.rightsBase = 0n
      expect(f.call(name, 3, ...args)).toBe(76)
      f.wasi.descriptors.get(0)!.rightsBase = 0n
      expect(f.call(name, 0, ...args)).toBe(76)
      expect(f.traces).toHaveLength(4)
      expect(f.diagnostics).toEqual([])
    })
  })
}

test("file-only operations preserve directory and stream errno choices", () => {
  using((f) => {
    f.wasi.descriptors.get(0)!.rightsBase = allRights
    for (const fd of [0, 3]) {
      expect(f.call("fd_allocate", fd, 0n, 1n)).toBe(28)
      expect(f.call("fd_filestat_set_size", fd, 1n)).toBe(28)
      expect(f.call("fd_tell", fd, -1)).toBe(70)
    }
    expect(f.call("fd_readdir", 0, -1, 0, 0n, -1)).toBe(54)
    expect(f.traces).toHaveLength(7)
    expect(f.diagnostics).toEqual([])
  })
})

test("sync callbacks keep optional file service errors and stream success distinct", () => {
  using((f) => {
    const sync = spyOn(f.fs, "sync").mockImplementation(() => 2)
    for (const name of ["fd_sync", "fd_datasync"]) {
      expect(f.call(name, f.fd)).toBe(2)
      expect(f.call(name, 3)).toBe(2)
      expect(f.call(name, 0)).toBe(0)
    }
    expect(f.traces).toHaveLength(6)
    expect(f.diagnostics).toEqual([])
    sync.mockRestore()
  })
})
