import assert from "node:assert/strict"
import { test } from "bun:test"
import type { FamilyAcceptanceSession } from "../../../tools/family-acceptance.ts"
import { compileWat } from "../../waffle/tests/fixtures/preview1-runtime.ts"
import { withPackedFindutils } from "./packed-findutils.ts"

// find classifies FIFOs and Unix sockets on Waffle. Preview 1 has no FIFO filetype, so the
// directory walk reports both as unknown, and find asks libc's stat for the type instead.
const DIR = "/workspace/types"
const MAKER = "/usr/bin/make-special-files"
const ROOT_FD = 3
const FIFO_MODE = 0o644
/** `runtime_net` wire values: the Unix domain and a stream socket. */
const UNIX_DOMAIN = 3
const STREAM = 1
const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** Where the maker's names and its socket descriptor live in guest memory. */
const MEMORY = { socketFd: 16, fifo: 64, link: 128, linkTarget: 192, address: 256 } as const
/** The link's target, relative to the link. */
const LINK_TARGET = "fifo"
const FIFO = `${DIR.slice(1)}/${LINK_TARGET}`
const LINK = `${DIR.slice(1)}/link`
/** The `runtime_net` Unix address: the domain byte, then the path. */
const ADDRESS = `${String.fromCharCode(UNIX_DOMAIN)}${DIR}/sock`

function watBytes(text: string): string {
  return Array.from(encoder.encode(text), (byte) => "\\" + byte.toString(16).padStart(2, "0")).join(
    "",
  )
}

/** Exits with `rc` plus `base` when `rc` is not zero, so the exit code names the failed step. */
const exitOnError = (base: number) =>
  `(if (local.get $rc) (then (call $proc_exit (i32.add (local.get $rc) (i32.const ${base})))))`

/** Makes a FIFO, binds a Unix stream socket, and links `link` to the FIFO, all under `DIR`. */
const makerWat = `
  (module
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (import "wasi_snapshot_preview1" "path_symlink" (func $symlink (param i32 i32 i32 i32 i32) (result i32)))
    (import "runtime_fs" "path_mkfifo" (func $mkfifo (param i32 i32 i32 i32) (result i32)))
    (import "runtime_net" "socket" (func $socket (param i32 i32 i32 i32) (result i32)))
    (import "runtime_net" "bind" (func $bind (param i32 i32 i32) (result i32)))
    (memory (export "memory") 1)
    (data (i32.const ${MEMORY.fifo}) "${watBytes(FIFO)}")
    (data (i32.const ${MEMORY.link}) "${watBytes(LINK)}")
    (data (i32.const ${MEMORY.linkTarget}) "${LINK_TARGET}")
    (data (i32.const ${MEMORY.address}) "${watBytes(ADDRESS)}")
    (func (export "_start")
      (local $rc i32)
      (local.set $rc (call $mkfifo (i32.const ${ROOT_FD}) (i32.const ${MEMORY.fifo}) (i32.const ${FIFO.length}) (i32.const ${FIFO_MODE})))
      ${exitOnError(0)}
      (local.set $rc (call $symlink (i32.const ${MEMORY.linkTarget}) (i32.const ${LINK_TARGET.length}) (i32.const ${ROOT_FD}) (i32.const ${MEMORY.link}) (i32.const ${LINK.length})))
      ${exitOnError(100)}
      (local.set $rc (call $socket (i32.const ${UNIX_DOMAIN}) (i32.const ${STREAM}) (i32.const 0) (i32.const ${MEMORY.socketFd})))
      ${exitOnError(200)}
      (local.set $rc (call $bind (i32.load (i32.const ${MEMORY.socketFd})) (i32.const ${MEMORY.address}) (i32.const ${encoder.encode(ADDRESS).length})))
      ${exitOnError(300)}))`

async function run(session: FamilyAcceptanceSession, executable: string, argv: string[]) {
  const stdin = session.filledPipe("")
  try {
    const result = await session.exec({
      executable,
      argv,
      cwd: "/",
      env: { PATH: "/usr/bin:/bin" },
      fds: [
        { child: 0, parent: stdin },
        { child: 1, parent: 1 },
        { child: 2, parent: 2 },
      ],
    })
    assert.equal(result.exit.kind, "exited")
    assert.equal(result.exit.code, 0, decoder.decode(result.stderr))
    assert.equal(decoder.decode(result.stderr), "")
    return decoder.decode(result.stdout)
  } finally {
    session.descriptors.close(stdin)
  }
}

/**
 * The paths find prints for `predicate`, sorted, since the walk follows directory order.
 * `options` go before the starting point, as `-L` must.
 */
async function found(
  session: FamilyAcceptanceSession,
  predicate: readonly string[],
  options: readonly string[] = [],
) {
  const argv = ["find"].concat(options, [DIR, "-mindepth", "1"], predicate)
  const output = await run(session, "/usr/bin/find", argv)
  return output.split("\n").filter(Boolean).toSorted()
}

async function verifySpecialFileTypes(session: FamilyAcceptanceSession) {
  await session.filesystem.mkdirp(DIR)
  await session.filesystem.writeFile(`${DIR}/file`, "regular\n")
  await run(session, MAKER, ["make-special-files"])

  assert.deepEqual(await found(session, ["-type", "p"]), [`${DIR}/fifo`])
  assert.deepEqual(await found(session, ["-type", "s"]), [`${DIR}/sock`])
  assert.deepEqual(await found(session, ["-type", "f"]), [`${DIR}/file`])
  assert.deepEqual(await found(session, ["-type", "l"]), [`${DIR}/link`])
  // -xtype classifies a symbolic link by its target, and other entries as -type does.
  assert.deepEqual(await found(session, ["-xtype", "p"]), [`${DIR}/fifo`, `${DIR}/link`])
  // -L follows the link, so the walk itself sees a FIFO behind it.
  assert.deepEqual(await found(session, ["-type", "p"], ["-L"]), [`${DIR}/fifo`, `${DIR}/link`])
  // %y is the entry's own type and %Y the type behind a link, as in GNU find.
  assert.deepEqual(await found(session, ["-printf", "%y %Y %p\\n"]), [
    `f f ${DIR}/file`,
    `l p ${DIR}/link`,
    `p p ${DIR}/fifo`,
    `s s ${DIR}/sock`,
  ])
  // Preview 1 cannot name a device either, so -type c needs the same fallback.
  const devices = await run(session, "/usr/bin/find", [
    "find",
    "/dev",
    "-maxdepth",
    "1",
    "-type",
    "c",
  ])
  const listed = devices.split("\n")
  for (const device of ["/dev/null", "/dev/zero"]) assert.ok(listed.includes(device), devices)
}

/**
 * Every mount root is inode 1 of its own filesystem, so only the device tells `/tmp` from `/`,
 * `/dev`, `/proc` or `/run`. find's `-samefile` compares device and inode.
 */
async function verifyMountRootIdentity(session: FamilyAcceptanceSession) {
  const argv = ["find", "/", "-maxdepth", "1", "-samefile", "/tmp"]
  assert.equal(await run(session, "/usr/bin/find", argv), "/tmp\n")
}

test("packed find tells special files apart, and mount roots apart by their device", async () => {
  const maker = await compileWat("make-special-files.wat", makerWat)
  const verify = async (session: FamilyAcceptanceSession) => {
    await verifySpecialFileTypes(session)
    await verifyMountRootIdentity(session)
  }
  await withPackedFindutils("file-types", verify, [
    { name: "special-files", programs: [{ path: MAKER, source: async () => maker }] },
  ])
}, 90_000)
