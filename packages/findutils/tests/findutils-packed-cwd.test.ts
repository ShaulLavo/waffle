import { tmpdir } from "node:os"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import type { ProgramPackage } from "@waffle-os/runtime/programs"
import {
  withProgramAcceptance,
  type FamilyAcceptanceSession,
} from "../../../tools/family-acceptance.ts"
import { packProgramPackage, readPackedProgram } from "../../../tools/program-package.ts"

const root = resolve(import.meta.dirname, "../../..")
const packageRoot = resolve(root, "packages/findutils")
const workerUrl = new URL("../../waffle/browser/preview1-worker.ts", import.meta.url)
const decoder = new TextDecoder()

function scratchBase(): string {
  const base = resolve(process.env.PROGRAM_CONSUMER_SCRATCH ?? tmpdir())
  mkdirSync(base, { recursive: true })
  return base
}

async function loadPackedFindutils(archive: string, extractDir: string): Promise<ProgramPackage> {
  execFileSync("tar", ["-xzf", archive, "-C", extractDir], { stdio: "pipe" })
  const find = await readPackedProgram(extractDir, "find")
  const xargs = await readPackedProgram(extractDir, "xargs")
  return {
    name: "findutils-packed",
    programs: [
      {
        path: "/usr/bin/find",
        aliases: ["/bin/find"],
        prepared: find.prepared,
        source: async () => find.bytes,
      },
      {
        path: "/usr/bin/xargs",
        aliases: ["/bin/xargs"],
        prepared: xargs.prepared,
        source: async () => xargs.bytes,
      },
    ],
  }
}

async function execInCwd(
  session: FamilyAcceptanceSession,
  executable: string,
  argv: string[],
  cwd: string,
  env: Record<string, string>,
  input = "",
) {
  const stdin = session.filledPipe(input)
  try {
    return await session.exec({
      executable,
      argv,
      cwd,
      env,
      fds: [
        { child: 0, parent: stdin },
        { child: 1, parent: 1 },
        { child: 2, parent: 2 },
      ],
    })
  } finally {
    session.descriptors.close(stdin)
  }
}

async function verifyCwdCase(
  session: FamilyAcceptanceSession,
  cwd: string,
  env: Record<string, string>,
  outFile: string,
) {
  const findRel = await execInCwd(
    session,
    "/usr/bin/find",
    ["find", "sub", "-type", "f", "-print"],
    cwd,
    env,
  )
  assert.equal(findRel.exit.kind, "exited")
  assert.equal(findRel.exit.code, 0, decoder.decode(findRel.stderr))
  assert.equal(decoder.decode(findRel.stdout), "sub/hit.txt\n")
  assert.equal(decoder.decode(findRel.stderr), "")

  const findWrite = await execInCwd(
    session,
    "/usr/bin/find",
    ["find", "-files0-from", "roots.nul", "-fprint0", outFile],
    cwd,
    env,
  )
  assert.equal(findWrite.exit.kind, "exited")
  assert.equal(findWrite.exit.code, 0, decoder.decode(findWrite.stderr))
  const written = await session.filesystem.readFile(`${cwd}/${outFile}`)
  assert.ok(written, `expected ${cwd}/${outFile} to be written`)
  assert.equal(decoder.decode(written), "sub/hit.txt\0")

  const xargsRel = await execInCwd(
    session,
    "/usr/bin/xargs",
    ["xargs", "-a", "items.txt", "find"],
    cwd,
    env,
  )
  assert.equal(xargsRel.exit.kind, "exited")
  assert.equal(xargsRel.exit.code, 0, decoder.decode(xargsRel.stderr))
  assert.equal(decoder.decode(xargsRel.stdout), "sub\nsub/hit.txt\n")
  assert.equal(decoder.decode(xargsRel.stderr), "")
  assert.equal(xargsRel.launches.length, 2)
  assert.equal(xargsRel.launches[1]?.cwd, cwd)
  assert.deepEqual(xargsRel.launches[1]?.env, env)
}

async function verifyPackedFindutilsCases(session: FamilyAcceptanceSession) {
  const cwd = "/workspace/café"
  await session.filesystem.mkdirp(`${cwd}/sub`)
  await session.filesystem.writeFile(`${cwd}/sub/hit.txt`, "found\n")
  await session.filesystem.writeFile(`${cwd}/roots.nul`, "sub/hit.txt\0")
  await session.filesystem.writeFile(`${cwd}/items.txt`, "sub\n")

  await verifyCwdCase(session, cwd, { PATH: "/usr/bin:/bin" }, "absent-pwd.nul")
  await verifyCwdCase(
    session,
    cwd,
    { PATH: "/usr/bin:/bin", PWD: "/forged/missing-dir" },
    "forged-pwd.nul",
  )
}

test("packed find and xargs perform relative worker operations with absent and forged PWD", async () => {
  const archive = process.env.FINDUTILS_PACKAGE_ARCHIVE ?? packProgramPackage(packageRoot)
  const scratch = mkdtempSync(resolve(scratchBase(), "waffle-findutils-packed-cwd-"))
  try {
    const runtime = createRuntime({
      workers: { fs: new URL("../../waffle/browser/fs-worker.ts", import.meta.url) },
      filesystem: {
        storage: "memory",
      },
    })
    try {
      const packed = await loadPackedFindutils(archive, scratch)
      await withProgramAcceptance(
        { runtime, workerUrl, packages: [packed] },
        verifyPackedFindutilsCases,
      )
    } finally {
      await runtime.dispose()
    }
    assert.equal(runtime.disposed, true)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}, 90_000)
