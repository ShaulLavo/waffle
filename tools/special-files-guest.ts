import type { ProgramPackage } from "@waffle-os/runtime/programs"
import { compileWat } from "../packages/waffle/tests/fixtures/preview1-runtime.ts"

// A guest that makes the special files a host cannot: the runtime's filesystem API has no mkfifo
// or bind, so program tests that list FIFOs and Unix sockets run this first.

/** Where the package installs the guest. */
export const SPECIAL_FILES_PROGRAM = "/usr/bin/make-special-files"
/** The names the guest makes in its directory: a FIFO, a bound Unix socket, and a link to the FIFO. */
export const SpecialFile = { FIFO: "fifo", SOCKET: "sock", LINK: "link" } as const

const ROOT_FD = 3
const FIFO_MODE = 0o644
/** `runtime_net` wire values: the Unix domain and a stream socket. */
const UNIX_DOMAIN = 3
const STREAM = 1
/** Where the guest's names and its socket descriptor live in its memory. */
const MEMORY = { socketFd: 16, fifo: 64, link: 128, linkTarget: 192, address: 256 } as const
const encoder = new TextEncoder()

function watBytes(text: string): string {
  return Array.from(encoder.encode(text), (byte) => "\\" + byte.toString(16).padStart(2, "0")).join(
    "",
  )
}

/** Exits with `rc` plus `base` when `rc` is not zero, so the exit code names the failed step. */
const exitOnError = (base: number) =>
  `(if (local.get $rc) (then (call $proc_exit (i32.add (local.get $rc) (i32.const ${base})))))`

/** Makes a FIFO, links to it, and binds a Unix stream socket, all in the absolute `directory`. */
function makerWat(directory: string): string {
  const relative = directory.slice(1)
  const fifo = `${relative}/${SpecialFile.FIFO}`
  const link = `${relative}/${SpecialFile.LINK}`
  // The `runtime_net` Unix address: the domain byte, then the path.
  const address = `${String.fromCharCode(UNIX_DOMAIN)}${directory}/${SpecialFile.SOCKET}`
  return `
  (module
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (import "wasi_snapshot_preview1" "path_symlink" (func $symlink (param i32 i32 i32 i32 i32) (result i32)))
    (import "runtime_fs" "path_mkfifo" (func $mkfifo (param i32 i32 i32 i32) (result i32)))
    (import "runtime_net" "socket" (func $socket (param i32 i32 i32 i32) (result i32)))
    (import "runtime_net" "bind" (func $bind (param i32 i32 i32) (result i32)))
    (memory (export "memory") 1)
    (data (i32.const ${MEMORY.fifo}) "${watBytes(fifo)}")
    (data (i32.const ${MEMORY.link}) "${watBytes(link)}")
    (data (i32.const ${MEMORY.linkTarget}) "${SpecialFile.FIFO}")
    (data (i32.const ${MEMORY.address}) "${watBytes(address)}")
    (func (export "_start")
      (local $rc i32)
      (local.set $rc (call $mkfifo (i32.const ${ROOT_FD}) (i32.const ${MEMORY.fifo}) (i32.const ${encoder.encode(fifo).length}) (i32.const ${FIFO_MODE})))
      ${exitOnError(0)}
      (local.set $rc (call $symlink (i32.const ${MEMORY.linkTarget}) (i32.const ${SpecialFile.FIFO.length}) (i32.const ${ROOT_FD}) (i32.const ${MEMORY.link}) (i32.const ${encoder.encode(link).length})))
      ${exitOnError(100)}
      (local.set $rc (call $socket (i32.const ${UNIX_DOMAIN}) (i32.const ${STREAM}) (i32.const 0) (i32.const ${MEMORY.socketFd})))
      ${exitOnError(200)}
      (local.set $rc (call $bind (i32.load (i32.const ${MEMORY.socketFd})) (i32.const ${MEMORY.address}) (i32.const ${encoder.encode(address).length})))
      ${exitOnError(300)}))`
}

/** A package whose one program makes the special files in the absolute `directory`. */
export async function specialFilesPackage(directory: string): Promise<ProgramPackage> {
  const bytes = await compileWat("make-special-files.wat", makerWat(directory))
  return {
    name: "special-files",
    programs: [{ path: SPECIAL_FILES_PROGRAM, source: async () => bytes }],
  }
}
