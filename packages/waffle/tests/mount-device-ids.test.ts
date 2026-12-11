import { afterAll, beforeAll, expect, test } from "bun:test"
import { SUCCESS } from "../core/control/errno.js"
import { Filestat } from "../core/wasi/filestat.js"
import { LOOKUP_SYMLINK_FOLLOW } from "../core/wasi/preview1-flags.js"
import type { Runtime } from "../runtime.js"
import { compileWat, createPreview1Runtime } from "./fixtures/preview1-runtime.js"

// A guest's stat of each mount in the default layout, through the real runtime, the preview1 guest
// Worker and the kernel Worker. Every filesystem numbers its inodes from 1, so the mount roots
// share an inode number and only `st_dev` tells them apart, as on Linux.

const PROGRAM = "/bin/mount-device-ids"
const PREOPEN_ROOT = 3

/** The root store, both tmpfs mounts, procfs, devfs, a devfs node and a root-store file. */
const PATHS = [".", "tmp", "run", "proc", "dev", "dev/null", PROGRAM.slice(1)] as const
const MOUNT_ROOTS = [".", "tmp", "run", "proc", "dev"] as const

// Guest memory layout.
const COUNT_AT = 64
const IOV_AT = 80
const PATHS_AT = 128
const RESULTS_AT = 1024
/** One errno byte per path, then one Preview 1 filestat per path. */
const STATS_AT = RESULTS_AT + 8 * Math.ceil(PATHS.length / 8)
const RESULT_BYTES = STATS_AT - RESULTS_AT + Filestat.Bytes * PATHS.length

/** `_start` stats each path, then writes the errnos and filestats to stdout. */
function guestWat(): string {
  let offset = PATHS_AT
  const data: string[] = []
  const stats = PATHS.map((path, index) => {
    data.push(`(data (i32.const ${offset}) "${path}")`)
    const call = `(i32.store8 (i32.const ${RESULTS_AT + index})
      (call $path_filestat_get (i32.const ${PREOPEN_ROOT}) (i32.const ${LOOKUP_SYMLINK_FOLLOW})
        (i32.const ${offset}) (i32.const ${path.length}) (i32.const ${STATS_AT + Filestat.Bytes * index})))`
    offset += path.length
    return call
  })
  return `(module
  (import "wasi_snapshot_preview1" "path_filestat_get"
    (func $path_filestat_get (param i32 i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  ${data.join("\n  ")}
  (func (export "_start")
    ${stats.join("\n    ")}
    (i32.store (i32.const ${IOV_AT}) (i32.const ${RESULTS_AT}))
    (i32.store (i32.const ${IOV_AT + 4}) (i32.const ${RESULT_BYTES}))
    (drop (call $fd_write (i32.const 1) (i32.const ${IOV_AT}) (i32.const 1) (i32.const ${COUNT_AT})))))`
}

let runtime: Runtime | undefined
const seen = new Map<(typeof PATHS)[number], { errno: number; dev: bigint; ino: bigint }>()

beforeAll(async () => {
  runtime = createPreview1Runtime()
  const source = await compileWat("mount-device-ids.wat", guestWat())
  runtime.registerProgram(PROGRAM, { adapter: "preview1", source })
  await runtime.filesystem.writeFile(PROGRAM, source, { mode: 0o755 })
  const run = await runtime.run(PROGRAM, [], { stdout: { limitBytes: 1024 } })
  expect(run.exit).toMatchObject({ kind: "exited", code: 0 })
  const bytes = run.stdout.bytes
  expect(bytes.length).toBe(RESULT_BYTES)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (const [index, path] of PATHS.entries()) {
    const stat = STATS_AT - RESULTS_AT + Filestat.Bytes * index
    seen.set(path, {
      errno: bytes[index]!,
      dev: view.getBigUint64(stat + Filestat.Dev, true),
      ino: view.getBigUint64(stat + Filestat.Ino, true),
    })
  }
}, 30_000)

afterAll(async () => {
  await runtime?.dispose()
})

test("every stat succeeds", () => {
  expect(Array.from(seen, ([path, { errno }]) => ({ path, errno }))).toEqual(
    PATHS.map((path) => ({ path, errno: SUCCESS })),
  )
})

test("the mount roots share an inode number and each has its own device", () => {
  const roots = MOUNT_ROOTS.map((path) => seen.get(path)!)
  expect(new Set(roots.map((root) => root.ino)).size).toBe(1)
  const devices = roots.map((root) => root.dev)
  expect(devices).not.toContain(0n)
  expect(new Set(devices).size).toBe(MOUNT_ROOTS.length)
})

test("a file reports the device of the filesystem that holds it", () => {
  expect(seen.get("dev/null")!.dev).toBe(seen.get("dev")!.dev)
  expect(seen.get(PROGRAM.slice(1))!.dev).toBe(seen.get(".")!.dev)
})
