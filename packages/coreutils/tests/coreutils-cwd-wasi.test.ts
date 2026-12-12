import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { brotliDecompressSync, gunzipSync } from "node:zlib"
import { test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { FilesystemClient } from "@waffle-os/runtime/adapter/worker"
import type { ProgramPackage } from "@waffle-os/runtime/programs"
import {
  runFamilyAcceptance,
  type Execution,
  type FamilyAcceptanceSession,
} from "../../../tools/family-acceptance.ts"
import { stripWasmNames } from "../../../tools/program-build-tools.ts"
import { validateProgramDerivation } from "../../../tools/program-derivation.ts"
import {
  WASI_COMMAND_STARTUP_INVENTORY,
  verifyLinkedInventoryArtifacts,
  type LinkedInventoryArtifact,
} from "../../../tools/wasi-command-startup-inventory.ts"
import {
  packageRoot,
  programReleaseDirectory,
  releaseDirectory,
  workspaceRoot,
} from "../scripts/build-config.ts"
import { coreutilsNames, symbolPrograms } from "../scripts/programs.ts"
import { wafflifyPreparation } from "../../../tools/program-wafflify.ts"

const decoder = new TextDecoder()
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex")
const empty: ProgramPackage = { name: "empty-cwd-session", programs: [] }

type CoreutilsCatalog = typeof import("../src/index.ts").coreutils
type PwdMode = "absent" | "forged"

function scratchBase(): string {
  const configured =
    process.env.COREUTILS_SCRATCH_ROOT ??
    process.env.PROGRAM_CONSUMER_SCRATCH ??
    process.env.RUNNER_TEMP ??
    tmpdir()
  return existsSync(configured) ? configured : tmpdir()
}

function routeIdByCommand(): Map<string, string> {
  const map = new Map<string, string>()
  for (const route of WASI_COMMAND_STARTUP_INVENTORY) {
    if (route.packageName !== "coreutils" || route.status !== "shared-crt") continue
    for (const command of route.commands) map.set(command, route.id)
  }
  return map
}

function verifyReleaseArtifactsAgainstInventory(): void {
  const byCommand = routeIdByCommand()
  const artifacts: LinkedInventoryArtifact[] = []
  for (const name of coreutilsNames) {
    const routeId = byCommand.get(name)
    assert.ok(routeId, `Missing shared-crt startup inventory route for ${name}`)
    const wasmPath = resolve(programReleaseDirectory(name), `${name}.wasm`)
    assert.ok(existsSync(wasmPath), `Missing built release guest: ${wasmPath}`)
    artifacts.push({ routeId, wasmPath })
  }
  verifyLinkedInventoryArtifacts(artifacts)
}

function verifyPackedAssets(installedRoot: string, expectedRoot: string): void {
  for (const name of coreutilsNames) {
    const wasmPath = realpathSync(resolve(installedRoot, "dist", `${name}.wasm`))
    assert.ok(wasmPath.startsWith(expectedRoot), `Packed ${name} escaped node_modules: ${wasmPath}`)
    const packedBytes = readFileSync(wasmPath)
    const stagedBytes = readFileSync(resolve(packageRoot, "dist", `${name}.wasm`))
    assert.deepEqual(packedBytes, stagedBytes, `Packed ${name}.wasm differs from dist/${name}.wasm`)
    assert.ok(
      stripWasmNames(packedBytes) === packedBytes,
      `Packed ${name}.wasm retains name section`,
    )
    const imports = WebAssembly.Module.imports(new WebAssembly.Module(packedBytes))
    assert.ok(
      imports.some(
        (entry) =>
          entry.kind === "function" && entry.module === "runtime_proc" && entry.name === "cwd",
      ),
      `Packed ${name}.wasm must import runtime_proc.cwd`,
    )
    const receipt: unknown = JSON.parse(
      readFileSync(resolve(installedRoot, "dist", `${name}-program.json`), "utf8"),
    )
    const symbols = symbolPrograms.has(name)
      ? readFileSync(resolve(installedRoot, "dist", `${name}-symbols.json`))
      : undefined
    validateProgramDerivation(receipt, packedBytes, undefined, symbols, wafflifyPreparation)
    assert.ok(
      gunzipSync(readFileSync(`${wasmPath}.gz`)).equals(packedBytes),
      `Packed ${name}.wasm.gz readback mismatch`,
    )
    assert.ok(
      brotliDecompressSync(readFileSync(`${wasmPath}.br`)).equals(packedBytes),
      `Packed ${name}.wasm.br readback mismatch`,
    )
  }
}

async function preparePackedConsumer(scratch: string): Promise<CoreutilsCatalog> {
  const coreutilsArchive =
    process.env.COREUTILS_PACKAGE_ARCHIVE ?? resolve(scratch, "coreutils.tgz")
  const runtimeArchive = resolve(scratch, "runtime.tgz")
  if (!process.env.COREUTILS_PACKAGE_ARCHIVE) {
    execFileSync("bun", ["pm", "pack", "--ignore-scripts", "--filename", coreutilsArchive], {
      cwd: packageRoot,
      stdio: "pipe",
    })
  }
  execFileSync("bun", ["pm", "pack", "--ignore-scripts", "--filename", runtimeArchive], {
    cwd: resolve(workspaceRoot, "packages/waffle"),
    stdio: "pipe",
  })
  const consumer = resolve(scratch, "consumer")
  mkdirSync(consumer, { recursive: true })
  const dependencies = {
    "@waffle-os/runtime": `file:${runtimeArchive}`,
    "@waffle-os/coreutils": `file:${coreutilsArchive}`,
  }
  writeFileSync(
    resolve(consumer, "package.json"),
    JSON.stringify(
      { private: true, type: "module", dependencies, overrides: dependencies },
      null,
      2,
    ),
  )
  // The readback below checks real paths inside this consumer, including with an isolated global store configured.
  execFileSync("bun", ["install", "--ignore-scripts", "--linker=hoisted", "--backend=copyfile"], {
    cwd: consumer,
    stdio: "pipe",
    timeout: 60_000,
  })

  const installedRoot = resolve(consumer, "node_modules/@waffle-os/coreutils")
  const expectedRoot = resolve(consumer, "node_modules") + "/"
  assert.ok(!existsSync(resolve(installedRoot, "crates/utilities/target")), "packed Cargo output")
  verifyPackedAssets(installedRoot, expectedRoot)

  const entryUrl = pathToFileURL(resolve(installedRoot, "src/index.ts")).href
  const imported: unknown = await import(entryUrl)
  assert.ok(imported && typeof imported === "object" && "coreutils" in imported)
  return imported.coreutils as CoreutilsCatalog
}

async function createSymlink(
  session: FamilyAcceptanceSession,
  linkPath: string,
  target: string,
): Promise<void> {
  const files = new FilesystemClient(
    session.runtime.filesystem.connect(session.runtime.filesystem.createIdentity()),
  )
  try {
    const root = files.preopen("/")
    files.retain(root)
    try {
      const destination = files.resolve(root, linkPath.slice(1))
      assert.ok(typeof destination === "object")
      const status = files.symlink(destination, target)
      assert.equal(status, 0, `symlink failed for ${linkPath}`)
    } finally {
      files.release(root)
    }
  } finally {
    files.dispose()
  }
}

async function seedFixtureTree(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp("/cwd-qual/work/sub-dir")
  await session.filesystem.mkdirp("/cwd-qual/work/bin")
  await session.filesystem.mkdirp("/cwd-qual/decoy/sub-dir")
  await session.filesystem.mkdirp("/cwd-qual/decoy/bin")

  await session.filesystem.writeFile("/cwd-qual/work/sample.txt", "real-work-payload\n")
  await session.filesystem.writeFile("/cwd-qual/decoy/sample.txt", "decoy-payload\n")
  await session.filesystem.writeFile("/cwd-qual/work/lines.txt", "zebra\nalpha\n")
  await session.filesystem.writeFile("/cwd-qual/decoy/lines.txt", "decoy-only\n")
  await session.filesystem.writeFile("/cwd-qual/work/dups.txt", "keep\nkeep\nnext\n")
  await session.filesystem.writeFile("/cwd-qual/decoy/dups.txt", "decoy\n")
  await session.filesystem.writeFile("/cwd-qual/work/fields.txt", "left:real-field:right\n")
  await session.filesystem.writeFile("/cwd-qual/decoy/fields.txt", "left:decoy-field:right\n")
  await session.filesystem.writeFile("/cwd-qual/work/words.txt", "one\ntwo\nthree\n")
  await session.filesystem.writeFile("/cwd-qual/decoy/words.txt", "decoy\n")
  await session.filesystem.writeFile("/cwd-qual/work/stamp.txt", "real-stamp\n")
  await session.filesystem.writeFile("/cwd-qual/decoy/only-in-decoy.txt", "decoy\n")
  await session.filesystem.writeFile("/cwd-qual/work/sub-dir/sub-file.txt", "from-sub-dir\n")
  await session.filesystem.writeFile("/cwd-qual/decoy/sub-dir/decoy-file.txt", "from-decoy\n")

  for (const mode of ["absent", "forged"] as const) {
    await session.filesystem.writeFile(`/cwd-qual/work/src-mv-${mode}.txt`, `mv-${mode}\n`)
    await session.filesystem.writeFile(`/cwd-qual/decoy/src-mv-${mode}.txt`, "decoy-mv\n")
    await session.filesystem.writeFile(`/cwd-qual/work/del-${mode}.txt`, `del-${mode}\n`)
    await session.filesystem.writeFile(`/cwd-qual/decoy/del-${mode}.txt`, "decoy-del\n")
  }

  await createSymlink(session, "/cwd-qual/work/bin/tool", "/usr/bin/echo")
  await createSymlink(session, "/cwd-qual/decoy/bin/tool", "/usr/bin/seq")
}

function modeEnv(mode: PwdMode, extra: Record<string, string> = {}): Record<string, string> {
  const base: Record<string, string> = { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC0" }
  if (mode === "forged") base.PWD = "/cwd-qual/decoy"
  return { ...base, ...extra }
}

async function execUtility(
  session: FamilyAcceptanceSession,
  command: string,
  args: readonly string[],
  mode: PwdMode,
  options: {
    readonly cwd?: string
    readonly input?: string
    readonly env?: Record<string, string>
  } = {},
): Promise<Execution> {
  const stdin = session.filledPipe(options.input ?? "")
  try {
    return await session.exec({
      executable: `/usr/bin/${command}`,
      argv: [command].concat(args),
      cwd: options.cwd ?? "/cwd-qual/work",
      env: modeEnv(mode, options.env),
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

function expectOk(result: Execution, expectedStdout: string, label: string): void {
  assert.equal(result.exit.kind, "exited", `${label}: ${JSON.stringify(result.exit)}`)
  assert.equal(
    result.exit.status,
    0,
    `${label}: status=${result.exit.status} stderr=${JSON.stringify(decoder.decode(result.stderr))}`,
  )
  assert.equal(decoder.decode(result.stdout), expectedStdout, `${label}: stdout`)
  assert.equal(result.stderr.length, 0, `${label}: unexpected stderr`)
}

async function qualifyFileOps(session: FamilyAcceptanceSession, mode: PwdMode): Promise<void> {
  expectOk(
    await execUtility(session, "cp", ["sample.txt", `copied-${mode}.txt`], mode),
    "",
    `cp (${mode})`,
  )
  assert.equal(
    decoder.decode(await session.filesystem.readFile(`/cwd-qual/work/copied-${mode}.txt`)),
    "real-work-payload\n",
  )
  assert.equal(await session.filesystem.lookup(`/cwd-qual/decoy/copied-${mode}.txt`), undefined)

  expectOk(
    await execUtility(session, "mv", [`src-mv-${mode}.txt`, `moved-${mode}.txt`], mode),
    "",
    `mv (${mode})`,
  )
  assert.equal(
    decoder.decode(await session.filesystem.readFile(`/cwd-qual/work/moved-${mode}.txt`)),
    `mv-${mode}\n`,
  )
  assert.equal(await session.filesystem.lookup(`/cwd-qual/work/src-mv-${mode}.txt`), undefined)
  assert.ok(await session.filesystem.lookup(`/cwd-qual/decoy/src-mv-${mode}.txt`))

  expectOk(
    await execUtility(session, "nl", ["-ba", "-w1", "-s:", "lines.txt"], mode),
    "1:zebra\n2:alpha\n",
    `nl (${mode})`,
  )

  expectOk(await execUtility(session, "rm", [`del-${mode}.txt`], mode), "", `rm (${mode})`)
  assert.equal(await session.filesystem.lookup(`/cwd-qual/work/del-${mode}.txt`), undefined)
  assert.ok(await session.filesystem.lookup(`/cwd-qual/decoy/del-${mode}.txt`))

  expectOk(
    await execUtility(session, "touch", [`touched-${mode}.txt`], mode),
    "",
    `touch (${mode})`,
  )
  assert.ok(await session.filesystem.lookup(`/cwd-qual/work/touched-${mode}.txt`))
  assert.equal(await session.filesystem.lookup(`/cwd-qual/decoy/touched-${mode}.txt`), undefined)
}

async function qualifyTextAndLookup(
  session: FamilyAcceptanceSession,
  mode: PwdMode,
): Promise<void> {
  expectOk(
    await execUtility(session, "ls", ["-1", "sub-dir"], mode),
    "sub-file.txt\n",
    `ls sub-dir (${mode})`,
  )
  const lsRoot = await execUtility(session, "ls", ["-1"], mode)
  assert.equal(lsRoot.exit.status, 0, `ls cwd (${mode})`)
  const listed = decoder.decode(lsRoot.stdout).trim().split("\n")
  assert.ok(listed.includes("sample.txt"), `ls (${mode}) missing sample.txt`)
  assert.ok(!listed.includes("only-in-decoy.txt"), `ls (${mode}) read decoy directory`)

  expectOk(
    await execUtility(session, "sort", ["lines.txt"], mode),
    "alpha\nzebra\n",
    `sort (${mode})`,
  )
  expectOk(await execUtility(session, "uniq", ["dups.txt"], mode), "keep\nnext\n", `uniq (${mode})`)
  expectOk(
    await execUtility(session, "cut", ["-d:", "-f2", "fields.txt"], mode),
    "real-field\n",
    `cut (${mode})`,
  )
  expectOk(
    await execUtility(session, "wc", ["-l", "words.txt"], mode),
    "3 words.txt\n",
    `wc (${mode})`,
  )

  const dateReal = await execUtility(session, "date", ["-u", "-r", "stamp.txt", "+%s"], mode)
  assert.equal(dateReal.exit.status, 0, `date -r stamp.txt (${mode})`)
  assert.match(decoder.decode(dateReal.stdout), /^\d+\n$/)
  const dateDecoy = await execUtility(
    session,
    "date",
    ["-u", "-r", "only-in-decoy.txt", "+%s"],
    mode,
  )
  assert.equal(dateDecoy.exit.status, 1, `date must not see decoy-only file (${mode})`)

  expectOk(
    await execUtility(session, "which", ["tool"], mode, { env: { PATH: "bin" } }),
    "/cwd-qual/work/bin/tool\n",
    `which relative PATH (${mode})`,
  )
  expectOk(
    await execUtility(session, "which", ["./bin/tool"], mode),
    "/cwd-qual/work/bin/tool\n",
    `which relative operand (${mode})`,
  )

  expectOk(
    await execUtility(session, "dd", ["if=sample.txt", "status=none"], mode),
    "real-work-payload\n",
    `dd relative input (${mode})`,
  )
  const expectedDigest = sha256("real-work-payload\n")
  expectOk(
    await execUtility(session, "sha256sum", ["sample.txt"], mode),
    `${expectedDigest}  sample.txt\n`,
    `sha256sum (${mode})`,
  )
  expectOk(
    await execUtility(session, "echo", ["shared-crt"], mode),
    "shared-crt\n",
    `echo (${mode})`,
  )
  expectOk(
    await execUtility(session, "tr", ["a-z", "A-Z"], mode, { input: "waffle\n" }),
    "WAFFLE\n",
    `tr (${mode})`,
  )
  const clearVersion = await execUtility(session, "clear", ["-V"], mode)
  assert.equal(clearVersion.exit.status, 0, `clear -V (${mode})`)
  assert.match(decoder.decode(clearVersion.stdout), /^ncurses 6\.6/)
}

async function qualifyEnv(session: FamilyAcceptanceSession, mode: PwdMode): Promise<void> {
  expectOk(
    await execUtility(session, "env", ["-i", "FOO=bar"], mode),
    "FOO=bar\n",
    `env print-only (${mode})`,
  )

  const inherited = await execUtility(session, "env", ["cat", "sample.txt"], mode)
  expectOk(inherited, "real-work-payload\n", `env inherited cwd (${mode})`)
  assert.equal(inherited.launches[1]?.cwd, "/cwd-qual/work")

  const relativeChdir = await execUtility(
    session,
    "env",
    ["-C", "sub-dir", "cat", "sub-file.txt"],
    mode,
  )
  expectOk(relativeChdir, "from-sub-dir\n", `env -C relative (${mode})`)
  assert.equal(relativeChdir.launches[1]?.cwd, "/cwd-qual/work/sub-dir")

  const cleanEnvChdir = await execUtility(
    session,
    "env",
    ["-i", "-C", "sub-dir", "/usr/bin/cat", "sub-file.txt"],
    mode,
  )
  expectOk(cleanEnvChdir, "from-sub-dir\n", `env -i -C relative (${mode})`)
  assert.equal(cleanEnvChdir.launches[1]?.cwd, "/cwd-qual/work/sub-dir")
  assert.deepEqual(cleanEnvChdir.launches[1]?.env, {})

  const absoluteChdir = await execUtility(
    session,
    "env",
    ["-C", "/cwd-qual/decoy", "cat", "sample.txt"],
    mode,
  )
  expectOk(absoluteChdir, "decoy-payload\n", `env -C absolute (${mode})`)
  assert.equal(absoluteChdir.launches[1]?.cwd, "/cwd-qual/decoy")

  const missingChdir = await execUtility(
    session,
    "env",
    ["-C", "/cwd-qual/does-not-exist", "/usr/bin/echo", "never"],
    mode,
  )
  assert.equal(missingChdir.exit.status, 125, `env -C missing (${mode})`)
  assert.equal(missingChdir.stdout.length, 0)
  assert.ok(missingChdir.stderr.length > 0)
  assert.equal(missingChdir.launches.length, 1, "env -C failure must not spawn child")

  const chdirNoCmd = await execUtility(session, "env", ["-C", "sub-dir"], mode)
  assert.equal(chdirNoCmd.exit.status, 125, `env -C without command (${mode})`)
  assert.equal(chdirNoCmd.stdout.length, 0)
  assert.ok(chdirNoCmd.stderr.length > 0)
}

test("all packed coreutils link shared waffle-command-cwd.o and honor launch cwd under absent and forged PWD", async () => {
  if (!process.env.COREUTILS_PACKAGE_ARCHIVE || existsSync(releaseDirectory)) {
    verifyReleaseArtifactsAgainstInventory()
  }
  const baseScratch = scratchBase()
  mkdirSync(baseScratch, { recursive: true })
  const scratch = mkdtempSync(resolve(baseScratch, "waffle-coreutils-cwd-packed-"))
  let runtime: ReturnType<typeof createRuntime> | undefined
  try {
    const packedCoreutils = await preparePackedConsumer(scratch)
    runtime = createRuntime({
      workers: { fs: new URL("../../waffle/browser/fs-worker.ts", import.meta.url) },
      filesystem: {
        storage: "memory",
      },
    })

    await runFamilyAcceptance({
      runtime,
      workerUrl: new URL("../../waffle/browser/preview1-worker.ts", import.meta.url),
      assets: {
        coreutils: packedCoreutils,
        findutils: empty,
        grep: empty,
        sed: empty,
        ripgrep: empty,
      },
      cases: [
        {
          name: "packed coreutils shared CRT cwd across absent and forged PWD",
          family: "coreutils",
          run: async (session) => {
            await seedFixtureTree(session)
            for (const mode of ["absent", "forged"] as const) {
              await qualifyFileOps(session, mode)
              await qualifyTextAndLookup(session, mode)
              await qualifyEnv(session, mode)
            }
            assert.deepEqual(session.descriptors.inheritable(), [0, 1, 2])
          },
        },
      ],
    })
  } finally {
    await runtime?.dispose()
    rmSync(scratch, { recursive: true, force: true })
  }
  assert.equal(runtime?.disposed, true)
}, 120_000)
