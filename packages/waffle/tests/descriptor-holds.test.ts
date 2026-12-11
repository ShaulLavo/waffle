import { expect, test } from "bun:test"
import { RIGHT_FD_READ } from "../core/rights.js"
import { Filestat } from "../core/wasi/filestat.js"
import { FT_DIR, O_CREAT, O_EXCL } from "../core/wasi/preview1-flags.js"
import { OpenAccess } from "../core/open-access.js"
import { createSiblingVfsIdentity } from "../vfs/runtime-bridge.js"
import { VfsOpcode } from "../vfs/transport/lane-layout.js"
import { narrowSlotGrant } from "../vfs/transport/slot-description.js"
import { createKernelLane, type KernelLane } from "./fixtures/kernel-lane.js"
import { guestModule } from "./fixtures/publication-wasm.js"
import { connectTestVfsIdentity, createTestVfsIdentity } from "./vfs-test-fs.js"

const ROOT = 3
const PATH = 64
const OUT = 128
const SIZE = OUT + Filestat.Size
const encoder = new TextEncoder()
const filename = "file"
const contents = encoder.encode("original")
const create = O_CREAT | O_EXCL

const preview1 = guestModule("wasi_snapshot_preview1", [
  {
    name: "path_open",
    parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i32"],
  },
  { name: "fd_close", parameters: ["i32"] },
  { name: "fd_renumber", parameters: ["i32", "i32"] },
  { name: "fd_filestat_get", parameters: ["i32", "i32"] },
  { name: "path_filestat_get", parameters: ["i32", "i32", "i32", "i32", "i32"] },
])

const profile = guestModule("runtime_fs", [
  {
    name: "path_open_mode",
    parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i32", "i32"],
  },
  {
    name: "path_open_cooperative",
    parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i64", "i32"],
  },
  { name: "path_truncate", parameters: ["i32", "i32", "i32", "i64"] },
  { name: "watch_open", parameters: ["i32", "i32", "i32"] },
  { name: "watch_close", parameters: ["i32"] },
  { name: "chdir", parameters: ["i32", "i32"] },
  { name: "umask", parameters: ["i32", "i32"] },
])

/** A renumbers a regular file with no path rights over B's root. No lookup through
 * the replacement could produce the original result, even if it ignored rights. */
function withReplacement(run: (b: KernelLane, replace: () => void) => void, close = false): void {
  const identity = createTestVfsIdentity()
  const a = createKernelLane(connectTestVfsIdentity(identity), preview1)
  let sibling: KernelLane | undefined
  try {
    const b = createKernelLane(
      connectTestVfsIdentity(createSiblingVfsIdentity(identity)),
      preview1,
      { sibling: true, profile, snapshotInherited: true },
    )
    sibling = b
    a.fs.writeFile("/file", contents)
    new Uint8Array(a.memory.buffer, PATH).set(encoder.encode(filename))
    expect(a.call("path_open", ROOT, 0, PATH, filename.length, 0, RIGHT_FD_READ, 0n, 0, OUT)).toBe(
      0,
    )
    const replacement = new DataView(a.memory.buffer).getUint32(OUT, true)
    expect(b.wasi.descriptors.get(ROOT)?.preopen).toBe("/")
    new Uint8Array(b.memory.buffer, PATH).set(encoder.encode(filename))
    let replaced = false
    run(b, () => {
      if (close) expect(a.call("fd_close", ROOT)).toBe(0)
      else expect(a.call("fd_renumber", replacement, ROOT)).toBe(0)
      replaced = true
    })
    expect(replaced).toBe(true)
    expect(b.wasi.descriptors.get(ROOT)?.resource.kind).toBe("file")
  } finally {
    try {
      sibling?.dispose()
    } finally {
      a.dispose()
    }
  }
}

/** Interleave a sibling operation immediately after a successful reply, still inside the call. */
function afterReply(b: KernelLane, opcode: number, action: () => void): void {
  const client = b.fs.client
  const invoke = client.invokeSync.bind(client)
  client.invokeSync = (op, ...args) => {
    const reply = invoke(op, ...args)
    if (op === opcode && reply.errno === 0) {
      client.invokeSync = invoke
      action()
    }
    return reply
  }
}

for (const op of ["path_open", "path_open_mode", "path_open_cooperative"] as const) {
  test(`${op} finishes an exclusive create after its directory is replaced at OPENAT`, () => {
    withReplacement((b, replace) => {
      new Uint8Array(b.memory.buffer, PATH).set(encoder.encode("made"))
      afterReply(b, VfsOpcode.OPENAT, replace)
      const args = [ROOT, 0, PATH, 4, create, RIGHT_FD_READ, 0n, 0]
      if (op === "path_open") expect(b.call(op, ...args, OUT)).toBe(0)
      else expect(b.profileCall(op, ...args, op === "path_open_mode" ? 0o644 : -1n, OUT)).toBe(0)
      expect(b.fs.client.readFileSync("/made").bytes).toHaveLength(0)
    })
  })
}

test("an open can reuse the number of its own directory after a sibling closes it", () => {
  withReplacement((b, close) => {
    afterReply(b, VfsOpcode.STAT_AT, close)
    expect(
      b.call("path_open", ROOT, 0, PATH, filename.length, O_CREAT, RIGHT_FD_READ, 0n, 0, OUT),
    ).toBe(0)
    expect(new DataView(b.memory.buffer).getUint32(OUT, true)).toBe(ROOT)
  }, true)
})

test("path_truncate uses the directory where it found the file", () => {
  withReplacement((b, replace) => {
    afterReply(b, VfsOpcode.STAT_AT, () => openDirectory(b, replace))
    expect(b.profileCall("path_truncate", ROOT, PATH, filename.length, 2n)).toBe(0)
    expect(b.fs.client.readFileSync("/file").bytes).toEqual(contents.slice(0, 2))
  })
})

/** Force a directory open during a lookup even on a cache hit. Its reference is
 * independent of the directory operand that authorizes the rest of the call. */
function openDirectory(b: KernelLane, replace: () => void): void {
  const client = b.fs.client
  const fd = client.openSync("/", { access: OpenAccess.READ, directory: true })
  try {
    replace()
  } finally {
    client.closeFdSync(fd)
  }
}

function beforeStat(b: KernelLane, replace: () => void): void {
  const client = b.fs.client
  const invoke = client.invokeSync.bind(client)
  client.invokeSync = (opcode, ...args) => {
    if (opcode === VfsOpcode.FSTAT || opcode === VfsOpcode.STAT_AT) {
      client.invokeSync = invoke
      openDirectory(b, replace)
    }
    return invoke(opcode, ...args)
  }
}

for (const op of ["path_filestat_get", "fd_filestat_get"] as const) {
  test(`${op} survives a renumber between a directory open and stat`, () => {
    withReplacement((b, replace) => {
      beforeStat(b, replace)
      if (op === "fd_filestat_get") {
        expect(b.call(op, ROOT, OUT)).toBe(0)
        expect(new DataView(b.memory.buffer).getUint8(OUT + Filestat.Filetype)).toBe(FT_DIR)
        return
      }
      expect(b.call(op, ROOT, 0, PATH, filename.length, OUT)).toBe(0)
      expect(new DataView(b.memory.buffer).getBigUint64(SIZE, true)).toBe(BigInt(contents.length))
    })
  })
}

test("chdir keeps its root grant after a directory lookup", () => {
  withReplacement((b, replace) => {
    const client = b.fs.client
    const chdir = client.chdirSync.bind(client)
    client.chdirSync = (path) => {
      openDirectory(b, replace)
      chdir(path)
    }
    new Uint8Array(b.memory.buffer, PATH).set(encoder.encode("/"))
    expect(b.profileCall("chdir", PATH, 1)).toBe(0)
  })
})

test("watch_open keeps its grant for work after the watch was installed", () => {
  withReplacement((b, replace) => {
    afterReply(b, VfsOpcode.WATCH_OPEN, () => {
      replace()
      b.fs.writeFile("/watched", contents)
    })
    expect(b.profileCall("watch_open", ROOT, 0, OUT)).toBe(0)
    expect(b.profileCall("watch_close", new DataView(b.memory.buffer).getUint32(OUT, true))).toBe(0)
    expect(b.fs.client.readFileSync("/watched").bytes).toEqual(contents)
  })
})

test("a nested import does not inherit the interrupted call's grant", () => {
  withReplacement((b, replace) => {
    let maskResult: number | undefined
    afterReply(b, VfsOpcode.WATCH_OPEN, () => {
      narrowSlotGrant(b.fs.client, ROOT, 0n, 0n)
      // A handler can enter a new import after the first operation has taken effect.
      maskResult = b.profileCall("umask", 0o022, OUT)
      replace()
    })
    expect(b.profileCall("watch_open", ROOT, 0, OUT)).toBe(0)
    expect(maskResult).toBe(0)
    expect(b.profileCall("watch_close", new DataView(b.memory.buffer).getUint32(OUT, true))).toBe(0)
  })
})
