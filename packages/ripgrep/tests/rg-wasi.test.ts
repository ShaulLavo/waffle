import { tmpdir } from "node:os"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import type { ProgramPackage } from "@waffle-os/runtime/programs"
import {
  withProgramAcceptance,
  type FamilyAcceptanceSession,
} from "../../../tools/family-acceptance.ts"
import { packProgramPackage, readPackedProgram } from "../../../tools/program-package.ts"
import { rgCases, rgFiles } from "./helpers/rg-fixtures.ts"

const root = resolve(import.meta.dirname, "../../..")
const packageRoot = resolve(root, "packages/ripgrep")
const workerUrl = new URL("../../waffle/browser/preview1-worker.ts", import.meta.url)
const decoder = new TextDecoder()

function scratchBase(): string {
  const base = resolve(process.env.PROGRAM_CONSUMER_SCRATCH ?? tmpdir())
  mkdirSync(base, { recursive: true })
  return base
}

async function loadPackedRipgrep(archive: string, extractDir: string): Promise<ProgramPackage> {
  execFileSync("tar", ["-xzf", archive, "-C", extractDir], { stdio: "pipe" })
  const rg = await readPackedProgram(extractDir, "rg")
  return {
    name: "ripgrep-packed",
    programs: [
      {
        path: "/usr/bin/rg",
        aliases: ["/bin/rg"],
        prepared: rg.prepared,
        source: async () => rg.bytes,
      },
    ],
  }
}

async function seedVfs(session: FamilyAcceptanceSession, base: string) {
  for (const [relativePath, content] of Object.entries(rgFiles)) {
    const fullPath = `${base}/${relativePath}`
    await session.filesystem.mkdirp(dirname(fullPath))
    await session.filesystem.writeFile(fullPath, content)
  }
}

async function execRg(
  session: FamilyAcceptanceSession,
  args: readonly string[],
  cwd: string,
  env: Record<string, string>,
  stdin = "",
) {
  const input = session.filledPipe(stdin)
  try {
    return await session.exec({
      executable: "/usr/bin/rg",
      argv: ["rg", "--no-heading", "--color=never"].concat(args),
      cwd,
      env,
      fds: [
        { child: 0, parent: input },
        { child: 1, parent: 1 },
        { child: 2, parent: 2 },
      ],
    })
  } finally {
    session.descriptors.close(input)
  }
}

async function verifyRgFixturesForEnv(
  session: FamilyAcceptanceSession,
  cwd: string,
  env: Record<string, string>,
) {
  const selectedCases = [rgCases[0], rgCases[1], rgCases[3]]
  for (const fixture of selectedCases) {
    assert.ok(fixture)
    const result = await execRg(session, fixture.args, cwd, env, fixture.stdin)
    assert.equal(result.exit.kind, "exited", fixture.name)
    assert.equal(result.exit.code, fixture.status, decoder.decode(result.stderr))
    assert.equal(decoder.decode(result.stdout), fixture.stdout, fixture.name)
    assert.equal(decoder.decode(result.stderr), fixture.error, fixture.name)
  }
}

async function verifyPackedRgCases(session: FamilyAcceptanceSession) {
  const cwd = "/workspace/café"
  await seedVfs(session, cwd)
  const envs: readonly Record<string, string>[] = [
    { PATH: "/usr/bin:/bin" },
    { PATH: "/usr/bin:/bin", PWD: "/forged/missing-dir" },
  ]
  for (const env of envs) await verifyRgFixturesForEnv(session, cwd, env)
}

test("packed ripgrep performs relative worker searches with absent and forged PWD", async () => {
  const archive = process.env.RIPGREP_PACKAGE_ARCHIVE ?? packProgramPackage(packageRoot)
  const scratch = mkdtempSync(resolve(scratchBase(), "waffle-rg-packed-cwd-"))
  try {
    const runtime = createRuntime({
      workers: { fs: new URL("../../waffle/browser/fs-worker.ts", import.meta.url) },
      filesystem: {
        storage: "memory",
      },
    })
    try {
      const packed = await loadPackedRipgrep(archive, scratch)
      await withProgramAcceptance({ runtime, workerUrl, packages: [packed] }, verifyPackedRgCases)
    } finally {
      await runtime.dispose()
    }
    assert.equal(runtime.disposed, true)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}, 90_000)
