import assert from "node:assert/strict"
import { test } from "bun:test"
import type { FamilyAcceptanceSession } from "../../../tools/family-acceptance.ts"
import {
  SPECIAL_FILES_PROGRAM,
  SpecialFile,
  specialFilesPackage,
} from "../../../tools/special-files-guest.ts"
import { withPackedFindutils } from "./packed-findutils.ts"

// find classifies FIFOs and Unix sockets on Waffle. Preview 1 has no FIFO filetype, so the
// directory walk reports both as unknown, and find asks libc's stat for the type instead.
const DIR = "/workspace/types"
const FIFO = `${DIR}/${SpecialFile.FIFO}`
const SOCKET = `${DIR}/${SpecialFile.SOCKET}`
const LINK = `${DIR}/${SpecialFile.LINK}`
const decoder = new TextDecoder()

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
  await run(session, SPECIAL_FILES_PROGRAM, ["make-special-files"])

  assert.deepEqual(await found(session, ["-type", "p"]), [FIFO])
  assert.deepEqual(await found(session, ["-type", "s"]), [SOCKET])
  assert.deepEqual(await found(session, ["-type", "f"]), [`${DIR}/file`])
  assert.deepEqual(await found(session, ["-type", "l"]), [LINK])
  // -xtype classifies a symbolic link by its target, and other entries as -type does.
  assert.deepEqual(await found(session, ["-xtype", "p"]), [FIFO, LINK])
  // -L follows the link, so the walk itself sees a FIFO behind it.
  assert.deepEqual(await found(session, ["-type", "p"], ["-L"]), [FIFO, LINK])
  // %y is the entry's own type and %Y the type behind a link, as in GNU find.
  assert.deepEqual(await found(session, ["-printf", "%y %Y %p\\n"]), [
    `f f ${DIR}/file`,
    `l p ${LINK}`,
    `p p ${FIFO}`,
    `s s ${SOCKET}`,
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
  const verify = async (session: FamilyAcceptanceSession) => {
    await verifySpecialFileTypes(session)
    await verifyMountRootIdentity(session)
  }
  await withPackedFindutils("file-types", verify, [await specialFilesPackage(DIR)])
}, 90_000)
