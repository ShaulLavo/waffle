import { afterEach, expect, test } from "bun:test"
import { RIGHT_FD_FILESTAT_GET, RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import { ReservedDevice } from "../core/filesystem.js"
import { NULL_DEVICE_INODE } from "../core/synthetic-files.js"
import { FT_CHAR } from "../core/wasi/constants.js"
import {
  DONE,
  PATHS,
  MAIN_FD,
  MAIN_FILESTAT,
  THREAD_FILESTAT,
  ROOT_FD,
  FILESTAT_SIZE,
  keep,
  bytes,
  awaitWord,
  spawnThread,
  loaded,
  pathSize,
  SiblingGuests,
} from "./fixtures/sibling-guests.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"

// An open `/dev/null` is the process-local null device, which stats with its own fixed inode; a
// stat of the bare path finds devfs's node, which a runtime's root always mounts. A thread reaches
// a `/dev/null` descriptor main opened through the kernel's relay and resolves the path through
// the process's one root, and must report both as main does.

const NULL_PATH = "dev/null"
const NULL_RIGHTS = RIGHT_FD_READ | RIGHT_FD_WRITE | RIGHT_FD_FILESTAT_GET
/** devfs's inode for its `/dev/null` node. */
const DEVFS_NULL_INODE = 2
/** Where main's and the thread's stats of the bare path land, beside their descriptor stats. */
const MAIN_PATH_FILESTAT = 4096
const THREAD_PATH_FILESTAT = 4160
/** Preview 1 filestat field offsets and its whole size. */
const FILESTAT_DEV = 0
const FILESTAT_INO = 8
const FILESTAT_FILETYPE = 16
const FILESTAT_BYTES = 64
const BYTE_MASK = 0xff

const guests = new SiblingGuests()
afterEach(() => guests.dispose())
useGlobalWorkerRestore(afterEach)
const { run, word, answers } = guests

const stat = (at: number) => Array.from({ length: FILESTAT_BYTES / 4 }, (_, i) => word(at + i * 4))

test("a thread stats a /dev/null main opened, and the bare path, as main does", async () => {
  const exit = await run(
    [
      bytes(PATHS, NULL_PATH),
      keep(
        0,
        `(call $path_open (i32.const ${ROOT_FD}) (i32.const 0) (i32.const ${PATHS})
          (i32.const ${NULL_PATH.length}) (i32.const 0) (i64.const ${NULL_RIGHTS})
          (i64.const 0) (i32.const 0) (i32.const ${MAIN_FD}))`,
      ),
      keep(1, `(call $fd_filestat_get ${loaded(MAIN_FD)} (i32.const ${MAIN_FILESTAT}))`),
      keep(2, pathSize(PATHS, NULL_PATH.length, MAIN_PATH_FILESTAT)),
      spawnThread(loaded(MAIN_FD)),
      awaitWord(DONE),
    ].join("\n"),
    [
      keep(3, `(call $fd_filestat_get (local.get $arg) (i32.const ${THREAD_FILESTAT}))`),
      keep(4, pathSize(PATHS, NULL_PATH.length, THREAD_PATH_FILESTAT)),
    ].join("\n"),
  )
  expect(exit).toMatchObject({ kind: "exited", code: 0 })
  expect(answers(5)).toEqual([0, 0, 0, 0, 0])
  // An open `/dev/null` is always the process-local device: the runtime's own file, with its
  // fixed inode.
  expect(word(MAIN_FILESTAT + FILESTAT_DEV)).toBe(ReservedDevice.RUNTIME)
  expect(word(MAIN_FILESTAT + FILESTAT_INO)).toBe(NULL_DEVICE_INODE)
  // A runtime's root mounts devfs, so the bare path finds devfs's own node.
  expect(word(MAIN_PATH_FILESTAT + FILESTAT_DEV)).toBe(ReservedDevice.DEVFS)
  expect(word(MAIN_PATH_FILESTAT + FILESTAT_INO)).toBe(DEVFS_NULL_INODE)
  for (const at of [MAIN_FILESTAT, MAIN_PATH_FILESTAT]) {
    expect(word(at + FILESTAT_FILETYPE) & BYTE_MASK).toBe(FT_CHAR)
    expect(word(at + FILESTAT_SIZE)).toBe(0)
  }
  expect(stat(THREAD_FILESTAT)).toEqual(stat(MAIN_FILESTAT))
  expect(stat(THREAD_PATH_FILESTAT)).toEqual(stat(MAIN_PATH_FILESTAT))
})
