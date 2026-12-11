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
  // LS_COLORS's FIFO (pi) and socket (so) colors reach the FIFO and the socket only.
  const colored = await ls(["--color=always"], { LS_COLORS: "pi=33:so=35" })
  assert.ok(colored.includes(`\x1b[33m${SpecialFile.FIFO}\x1b[0m`), JSON.stringify(colored))
  assert.ok(colored.includes(`\x1b[35m${SpecialFile.SOCKET}\x1b[0m`), JSON.stringify(colored))
  assert.ok(colored.includes("  file  "), JSON.stringify(colored))
}

test("ls names FIFOs and Unix sockets in long, classified and colored listings", async () => {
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
