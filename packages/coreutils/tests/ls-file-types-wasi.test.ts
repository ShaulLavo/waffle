import assert from "node:assert/strict"
import { test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { coreutils } from "../src/index.ts"
import {
  withProgramAcceptance,
  type FamilyAcceptanceSession,
} from "../../../tools/family-acceptance.ts"
import {
  SPECIAL_FILES_PROGRAM,
  SpecialFile,
  specialFilesPackage,
} from "../../../tools/special-files-guest.ts"

// ls names FIFOs and Unix sockets on Waffle. Preview 1 has no FIFO filetype and std's Metadata
// carries no mode on WASI, so ls reads the type and permission bits from libc's stat.
const DIR = "/workspace/types"
// An executable and a sticky, world-writable directory, whose -F marks and colors need the mode.
const MODES_DIR = "/workspace/modes"
const EXECUTABLE_MODE = 0o755
const STICKY_WORLD_WRITABLE_MODE = 0o1777
const decoder = new TextDecoder()

async function run(
  session: FamilyAcceptanceSession,
  executable: string,
  argv: string[],
  env: Record<string, string> = {},
) {
  const stdin = session.filledPipe("")
  try {
    const result = await session.exec({
      executable,
      argv,
      cwd: DIR,
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC", ...env },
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

async function verify(session: FamilyAcceptanceSession) {
  await session.filesystem.mkdirp(DIR)
  await session.filesystem.writeFile(`${DIR}/file`, "regular\n")
  await run(session, SPECIAL_FILES_PROGRAM, ["make-special-files"])
  await session.filesystem.mkdirp(`${MODES_DIR}/tmp`)
  await session.filesystem.chmod(`${MODES_DIR}/tmp`, STICKY_WORLD_WRITABLE_MODE)
  await session.filesystem.writeFile(`${MODES_DIR}/run`, "#!/bin/sh\n")
  await session.filesystem.chmod(`${MODES_DIR}/run`, EXECUTABLE_MODE)
  const ls = (args: string[], env?: Record<string, string>) =>
    run(session, "/usr/bin/ls", ["ls"].concat(args), env)

  // The type character and permission bits come from libc's st_mode, not a placeholder.
  const long = (await ls(["-l", "--time-style=+T"])).split("\n").slice(1, -1)
  assert.deepEqual(long, [
    `prw-r--r-- 1 somebody somegroup 0 T ${SpecialFile.FIFO}`,
    "-rw-r--r-- 1 somebody somegroup 8 T file",
    `lrwxrwxrwx 1 somebody somegroup 4 T ${SpecialFile.LINK} -> ${SpecialFile.FIFO}`,
    `srwxr-xr-x 1 somebody somegroup 0 T ${SpecialFile.SOCKET}`,
  ])
  assert.equal(
    await ls(["-F"]),
    `${SpecialFile.FIFO}|  file  ${SpecialFile.LINK}@  ${SpecialFile.SOCKET}=\n`,
  )
  // -L follows the link to the FIFO for its long line and its -F mark.
  assert.equal(
    await ls(["-lL", "--time-style=+T", SpecialFile.LINK]),
    `prw-r--r-- 1 somebody somegroup 0 T ${SpecialFile.LINK}\n`,
  )
  assert.equal(
    await ls(["-FL"]),
    `${SpecialFile.FIFO}|  file  ${SpecialFile.LINK}|  ${SpecialFile.SOCKET}=\n`,
  )
  assert.equal(await ls(["-F", MODES_DIR]), "run*  tmp/\n")

  // LS_COLORS's FIFO (pi) and socket (so) colors reach the FIFO and the socket only.
  const colored = await ls(["--color=always"], { LS_COLORS: "pi=33:so=35" })
  assert.ok(colored.includes(`\x1b[33m${SpecialFile.FIFO}\x1b[0m`), JSON.stringify(colored))
  assert.ok(colored.includes(`\x1b[35m${SpecialFile.SOCKET}\x1b[0m`), JSON.stringify(colored))
  assert.ok(colored.includes("  file  "), JSON.stringify(colored))
  // ln=target colors the link as the FIFO it points to.
  const target = await ls(["--color=always"], { LS_COLORS: "pi=33:so=35:ln=target" })
  assert.ok(target.includes(`\x1b[33m${SpecialFile.LINK}\x1b[0m`), JSON.stringify(target))
  // Without LS_COLORS, GNU's built-in colors apply: pi=33, so=01;35, ex=01;32, tw=30;42.
  assert.equal(
    await ls(["--color=always"]),
    `\x1b[0m\x1b[33m${SpecialFile.FIFO}\x1b[0m  file  \x1b[01;36m${SpecialFile.LINK}\x1b[0m  ` +
      `\x1b[01;35m${SpecialFile.SOCKET}\x1b[0m\n`,
  )
  assert.equal(
    await ls(["--color=always", MODES_DIR]),
    "\x1b[0m\x1b[01;32mrun\x1b[0m  \x1b[30;42mtmp\x1b[0m\n",
  )
}

test("ls types FIFOs, sockets and mode-marked entries in long, -F and colored listings", async () => {
  const runtime = createRuntime({
    workers: { fs: new URL("../../waffle/browser/fs-worker.ts", import.meta.url) },
    filesystem: { storage: "memory" },
    programs: { onDemand: [coreutils.pick("ls")] },
  })
  try {
    await runtime.programs.ready
    await withProgramAcceptance(
      {
        runtime,
        workerUrl: new URL("../../waffle/browser/preview1-worker.ts", import.meta.url),
        packages: [await specialFilesPackage(DIR)],
      },
      verify,
    )
  } finally {
    await runtime.dispose()
  }
}, 60_000)
