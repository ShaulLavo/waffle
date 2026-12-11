import { tmpdir } from "node:os"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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
const packageRoot = resolve(root, "packages/sed")
const harness = resolve(root, "tools/program-wasi-command.ts")
const workerUrl = new URL("../../waffle/browser/preview1-worker.ts", import.meta.url)
const decoder = new TextDecoder()

function scratchBase(): string {
  const base = resolve(process.env.PROGRAM_CONSUMER_SCRATCH ?? tmpdir())
  mkdirSync(base, { recursive: true })
  return base
}

function runNativeHarness(
  guest: string,
  hostRoot: string,
  cwd: string,
  args: readonly string[],
  env: readonly string[],
  stdin = "",
) {
  const envFlags = env.flatMap((entry) => ["--env", entry])
  const result = spawnSync(
    "node",
    [
      "--disable-warning=ExperimentalWarning",
      harness,
      "--dir",
      `/=${hostRoot}`,
      "--cwd",
      cwd,
      "--argv0",
      "sed",
    ].concat(envFlags, ["--", guest], args),
    { input: stdin, encoding: "utf8" },
  )
  if (result.error) throw result.error
  return result
}

async function loadPackedSed(archive: string, extractDir: string): Promise<ProgramPackage> {
  execFileSync("tar", ["-xzf", archive, "-C", extractDir], { stdio: "pipe" })
  const sed = await readPackedProgram(extractDir, "sed")
  return {
    name: "sed-packed",
    programs: [
      {
        path: "/usr/bin/sed",
        aliases: ["/bin/sed"],
        prepared: sed.prepared,
        source: async () => sed.bytes,
      },
    ],
  }
}

async function execSed(
  session: FamilyAcceptanceSession,
  argv: string[],
  cwd: string,
  env: Record<string, string>,
  input = "",
) {
  const stdin = session.filledPipe(input)
  try {
    return await session.exec({
      executable: "/usr/bin/sed",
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

test("sed native WASI harness resolves relative files and scripts via runtime_proc.cwd regardless of PWD", () => {
  const guest = resolve(packageRoot, "dist/sed.wasm")
  const scratch = mkdtempSync(resolve(scratchBase(), "waffle-sed-harness-"))
  try {
    const workdir = resolve(scratch, "workspace/café")
    mkdirSync(workdir, { recursive: true })
    writeFileSync(resolve(workdir, "input.txt"), "alpha\nbeta\n")
    writeFileSync(resolve(workdir, "extra.txt"), "extra\n")
    writeFileSync(resolve(workdir, "script.sed"), "s/alpha/ONE/\n")

    const envVariants: readonly (readonly string[])[] = [[], ["PWD=/forged/missing-dir"]]
    for (const [index, envFlags] of envVariants.entries()) {
      const outName = `out-${index}.txt`
      const substituted = runNativeHarness(
        guest,
        scratch,
        "/workspace/café",
        ["-f", "script.sed", "input.txt"],
        envFlags,
      )
      assert.equal(substituted.status, 0, substituted.stderr)
      assert.equal(substituted.stdout, "ONE\nbeta\n")
      assert.equal(substituted.stderr, "")

      const ioResult = runNativeHarness(
        guest,
        scratch,
        "/workspace/café",
        ["-e", "1r extra.txt", "-e", `s/alpha/WRITTEN/w ${outName}`, "input.txt"],
        envFlags,
      )
      assert.equal(ioResult.status, 0, ioResult.stderr)
      assert.equal(ioResult.stdout, "WRITTEN\nextra\nbeta\n")
      assert.equal(readFileSync(resolve(workdir, outName), "utf8"), "WRITTEN\n")
    }

    const rejected = runNativeHarness(
      guest,
      scratch,
      "/workspace/café",
      ["-i", "s/alpha/NO/", "input.txt"],
      [],
    )
    assert.equal(rejected.status, 1)
    assert.match(rejected.stderr, /in-place editing is not supported/)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

async function verifyPackedSedCases(session: FamilyAcceptanceSession) {
  const cwd = "/workspace/café"
  await session.filesystem.mkdirp(cwd)
  await session.filesystem.writeFile(`${cwd}/note.txt`, "alpha\nbeta\n")
  await session.filesystem.writeFile(`${cwd}/rules.sed`, "s/alpha/ALPHA/\n")

  const cases: readonly { env: Record<string, string>; outFile: string }[] = [
    { env: { PATH: "/usr/bin:/bin" }, outFile: "absent-out.txt" },
    {
      env: { PATH: "/usr/bin:/bin", PWD: "/forged/missing-dir" },
      outFile: "forged-out.txt",
    },
  ]
  for (const item of cases) {
    const scripted = await execSed(session, ["sed", "-f", "rules.sed", "note.txt"], cwd, item.env)
    assert.equal(scripted.exit.kind, "exited")
    assert.equal(scripted.exit.code, 0, decoder.decode(scripted.stderr))
    assert.equal(decoder.decode(scripted.stdout), "ALPHA\nbeta\n")

    const written = await execSed(
      session,
      ["sed", "-n", `s/alpha/WRITTEN/w ${item.outFile}`, "note.txt"],
      cwd,
      item.env,
    )
    assert.equal(written.exit.kind, "exited")
    assert.equal(written.exit.code, 0, decoder.decode(written.stderr))
    assert.equal(decoder.decode(written.stdout), "")
    const fileBytes = await session.filesystem.readFile(`${cwd}/${item.outFile}`)
    assert.ok(fileBytes, `expected ${cwd}/${item.outFile}`)
    assert.equal(decoder.decode(fileBytes), "WRITTEN\n")
  }
}

test("packed sed performs relative worker reads, scripts and writes with absent and forged PWD", async () => {
  const archive = process.env.SED_PACKAGE_ARCHIVE ?? packProgramPackage(packageRoot)
  const scratch = mkdtempSync(resolve(scratchBase(), "waffle-sed-packed-cwd-"))
  try {
    const runtime = createRuntime({
      workers: { fs: new URL("../../waffle/browser/fs-worker.ts", import.meta.url) },
      filesystem: {
        storage: "memory",
      },
    })
    try {
      const packed = await loadPackedSed(archive, scratch)
      await withProgramAcceptance({ runtime, workerUrl, packages: [packed] }, verifyPackedSedCases)
    } finally {
      await runtime.dispose()
    }
    assert.equal(runtime.disposed, true)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}, 90_000)
