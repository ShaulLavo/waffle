import { expect, test } from "bun:test"
import { Errno } from "../vfs/errno.js"
import {
  ERRNO_NONE,
  EndpointIoOp,
  FcntlFdCmd,
  VfsOpcode,
  requestChangedState,
} from "../vfs/transport/lane-layout.js"

const CHANGES = true
const READS = false

/** Request kinds whose class depends on their flags, listed in their own tables below. */
type FlaggedOpcode = "FCNTL_FD" | "ENDPOINT_IO"

/**
 * Whether each request kind changes observable state when it succeeds. Exhaustive: a new opcode
 * must choose its class here before this file type-checks or passes.
 */
const OPCODE_CLASSES: Record<Exclude<keyof typeof VfsOpcode, FlaggedOpcode>, boolean> = {
  FSTAT: READS,
  CLOSE: CHANGES,
  DUP: CHANGES,
  READ: CHANGES,
  PREAD: READS,
  WRITE: CHANGES,
  PWRITE: CHANGES,
  SEEK: CHANGES,
  FTRUNCATE: CHANGES,
  SYNC: CHANGES,
  FLOCK: CHANGES,
  FCNTL_LOCK: CHANGES,
  READ_FILE_FUSED: CHANGES,
  DUP2: CHANGES,
  CHDIR: CHANGES,
  GETCWD: READS,
  SYSTEM_INFO: READS,
  POLL: READS,
  OPENAT: CHANGES,
  READDIR_FD: READS,
  PROBE: READS,
  REALPATH: READS,
  FCHMOD: CHANGES,
  FUTIMENS: CHANGES,
  STAT_AT: READS,
  MKDIR_AT: CHANGES,
  UNLINK_AT: CHANGES,
  RMDIR_AT: CHANGES,
  RENAME_AT: CHANGES,
  LINK_AT: CHANGES,
  SYMLINK_AT: CHANGES,
  READLINK_AT: READS,
  APPEND_FD: CHANGES,
  CHMOD_AT: CHANGES,
  SET_TIMES_AT: CHANGES,
  TRUNCATE_AT: CHANGES,
  WATCH_OPEN: CHANGES,
  WATCH_READ: CHANGES,
  WATCH_CLOSE: CHANGES,
  BIND_SOCKET_AT: CHANGES,
  CONNECT_SOCKET_AT: CHANGES,
  WATCH_DRAIN: CHANGES,
  UMASK: CHANGES,
  ACCESS_AT: READS,
  FCHDIR: CHANGES,
  DESCRIBE_SLOT: READS,
  NARROW_GRANT: CHANGES,
  INSTALL_ENDPOINT: CHANGES,
  INSTALL_PIPE: CHANGES,
  CLOSE_MANY: CHANGES,
  RESERVE_FD: CHANGES,
  MKFIFO_AT: CHANGES,
}

const FCNTL_FD_CLASSES: Record<keyof typeof FcntlFdCmd, boolean> = {
  F_DUPFD: CHANGES,
  F_GETFD: READS,
  F_SETFD: CHANGES,
  F_GETFL: READS,
  F_SETFL: CHANGES,
  F_DUPFD_CLOEXEC: CHANGES,
}

const ENDPOINT_IO_CLASSES: Record<keyof typeof EndpointIoOp, boolean> = {
  READ: CHANGES,
  WRITE: CHANGES,
  POLL: READS,
  SEEK: CHANGES,
  TELL: READS,
}

const FLAGGED: Record<FlaggedOpcode, true> = { FCNTL_FD: true, ENDPOINT_IO: true }

const entries = <Key extends string>(table: Record<Key, boolean>) =>
  Object.entries(table) as [Key, boolean][]

test("the class tables name every request kind and sub-operation", () => {
  const named = Object.keys(OPCODE_CLASSES).concat(Object.keys(FLAGGED)).toSorted()
  expect(named).toEqual(Object.keys(VfsOpcode).toSorted())
  expect(Object.keys(FCNTL_FD_CLASSES).toSorted()).toEqual(Object.keys(FcntlFdCmd).toSorted())
  expect(Object.keys(ENDPOINT_IO_CLASSES).toSorted()).toEqual(Object.keys(EndpointIoOp).toSorted())
})

test("a request that succeeded changed state unless its kind only reads", () => {
  const classified = Object.fromEntries(
    entries(OPCODE_CLASSES).map(([name]) => [
      name,
      requestChangedState(VfsOpcode[name], 0, ERRNO_NONE),
    ]),
  )
  expect(classified).toEqual(OPCODE_CLASSES)
})

test("fcntl and endpoint requests are classified by their sub-operation", () => {
  const fcntl = Object.fromEntries(
    entries(FCNTL_FD_CLASSES).map(([name]) => [
      name,
      requestChangedState(VfsOpcode.FCNTL_FD, FcntlFdCmd[name], ERRNO_NONE),
    ]),
  )
  const endpoint = Object.fromEntries(
    entries(ENDPOINT_IO_CLASSES).map(([name]) => [
      name,
      requestChangedState(VfsOpcode.ENDPOINT_IO, EndpointIoOp[name], ERRNO_NONE),
    ]),
  )
  expect({ fcntl, endpoint }).toEqual({ fcntl: FCNTL_FD_CLASSES, endpoint: ENDPOINT_IO_CLASSES })
})

test("a request that failed changed nothing, except a CLOSE_MANY that closed what it could", () => {
  const changedOnFailure = Object.keys(VfsOpcode).filter((name) =>
    requestChangedState(VfsOpcode[name as keyof typeof VfsOpcode], 0, Errno.EBADF),
  )
  expect(changedOnFailure).toEqual(["CLOSE_MANY"])
})
