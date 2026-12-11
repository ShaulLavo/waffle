import { YAML } from "bun"
import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { startOwned } from "../packages/waffle/scripts/owned-command.ts"

const root = fileURLToPath(new URL("../", import.meta.url))

function workflowFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    return entry.isDirectory() ? workflowFiles(path) : [path]
  })
}

test("CI release downloads cannot use public-only setup actions or curl", () => {
  const findings = workflowFiles(join(root, ".github")).flatMap((path) => {
    const text = readFileSync(path, "utf8")
    return text
      .split("\n")
      .flatMap((line, index) =>
        /uses:\s*(?:oven-sh\/setup-bun|actions\/setup-node|mozilla-actions\/sccache-action|bytecodealliance\/actions\/wasmtime\/setup)@/.test(
          line,
        ) || /curl[^\n]*https:\/\/github\.com\/[^\s]+\/releases\/download\//.test(line)
          ? [`${path.slice(root.length)}:${index + 1}: ${line.trim()}`]
          : [],
      )
  })
  expect(findings).toEqual([])
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}
function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error("Expected mapping")
  return value
}
function steps(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error("Expected steps")
  return value.map(record)
}
const workflows = workflowFiles(join(root, ".github/workflows")).map((path) => ({
  path,
  workflow: record(YAML.parse(readFileSync(path, "utf8"))),
}))

function programReleaseJobs(): Record<string, unknown> {
  const workflow = workflows.find(({ path }) => path.endsWith("/program-release.yml"))?.workflow
  return record(workflow?.jobs)
}

function programReleaseStep(name: string): string {
  const allSteps = Object.values(programReleaseJobs()).flatMap((job) => steps(record(job).steps))
  const script = allSteps.find((step) => step.name === name)?.run
  if (typeof script !== "string") throw new Error(`Missing program release step ${name}`)
  return script
}

test("the program publish job retries from the qualified artifact without building", () => {
  const jobs = programReleaseJobs()
  const release = record(jobs.release)
  const publish = record(jobs.publish)
  expect(record(release.outputs).staged_artifact).toBe("${{ steps.staged.outputs.artifact-id }}")
  const build = steps(release.steps).find(
    (step) => step.name === "Prepare every family in the closure with its own route",
  )
  expect(record(build?.env).WASI_LIBC_SCRATCH_ROOT).toBe("${{ runner.temp }}")
  expect(publish.needs).toBe("release")
  const publishSteps = steps(publish.steps)
  const download = publishSteps.findIndex((step) => step.uses === "actions/download-artifact@v4")
  const npm = publishSteps.findIndex(
    (step) => step.name === "Publish retained program packages to npm",
  )
  expect(download).toBeGreaterThanOrEqual(0)
  expect(npm).toBeGreaterThan(download)
  const inputs = record(publishSteps[download]?.with)
  expect(inputs["artifact-ids"]).toBe("${{ needs.release.outputs.staged_artifact }}")
  expect(inputs["run-id"]).toBe("${{ github.run_id }}")
  const retained = publishSteps.findIndex(
    (step) =>
      record(step.with ?? {})["artifact-ids"] === "${{ needs.release.outputs.npm_artifact }}",
  )
  expect(retained).toBeGreaterThan(download)
  expect(retained).toBeLessThan(npm)
  expect(publishSteps[npm]?.run).toContain("--publish-dir .build/program-release/npm")
  expect(publishSteps.map((step) => step.run).join("\n")).not.toMatch(
    /build-python|prepare:package/,
  )
})

test("program qualification fetches the full locked Cargo graph and prepares JS inputs before gate tests", () => {
  const build = steps(record(programReleaseJobs().release).steps)
  const fixtures = build.findIndex(
    (step) => step.uses === "./.github/actions/program-source-archive-fixtures",
  )
  const fetch = build.findIndex(
    (step) => step.name === "Fetch locked Cargo sources for offline notices",
  )
  const preflight = build.findIndex(
    (step) => step.name === "Preflight JS program preparation before release-gate tests",
  )
  const gateTests = build.findIndex((step) => step.name === "Verify release gate tests")
  const prepare = build.findIndex(
    (step) => step.name === "Prepare every family in the closure with its own route",
  )
  expect(fetch).toBeGreaterThanOrEqual(0)
  expect(fixtures).toBeGreaterThanOrEqual(0)
  expect(fixtures).toBeLessThan(fetch)
  expect(record(build[fixtures]?.with)["cache-scope"]).toBe(
    "release-python-${{ contains(env.FAMILIES, 'python') }}",
  )
  expect(preflight).toBeGreaterThan(fetch)
  expect(gateTests).toBeGreaterThan(preflight)
  expect(prepare).toBeGreaterThan(gateTests)
  const fetchScript = String(build[fetch]?.run)
  const preTestPrepareChecksums = fetchScript.indexOf(
    "node packages/coreutils/scripts/prepare-checksum-source.ts",
  )
  const preTestFetchChecksums = fetchScript.indexOf(
    "cargo fetch --locked --manifest-path packages/coreutils/crates/checksums/Cargo.toml",
  )
  const preTestPrepareUtilities = fetchScript.indexOf(
    "node packages/coreutils/scripts/prepare-utilities-source.ts",
  )
  const preTestFetchUtilities = fetchScript.indexOf(
    "cargo fetch --locked --manifest-path packages/coreutils/crates/utilities/Cargo.toml",
  )
  const preTestPrepareRipgrep = fetchScript.indexOf(
    "node packages/ripgrep/scripts/build-rg.ts --prepare-only",
  )
  const preTestFetchRipgrep = fetchScript.indexOf(
    "cargo fetch --locked --manifest-path packages/ripgrep/.sources/ripgrep/Cargo.toml",
  )
  expect(fetchScript).toContain("cargo fetch --locked")
  expect(fetchScript).toContain("cargo fetch --locked --manifest-path packages/sed/Cargo.toml")
  // Archives of prepared families vendor the wafflify crates' whole lock, dev and target-specific
  // packages included, which the CLI build alone never downloads.
  const cratesFetch = "cargo fetch --locked --manifest-path crates/Cargo.toml"
  expect(fetchScript).toContain(cratesFetch)
  const releaseCache = build.find((step) => step.name === "Cache program builds")
  expect(String(record(releaseCache?.with).key)).toContain("'crates/Cargo.lock'")
  expect(preTestPrepareChecksums).toBeGreaterThanOrEqual(0)
  expect(preTestFetchChecksums).toBeGreaterThan(preTestPrepareChecksums)
  expect(preTestPrepareUtilities).toBeGreaterThan(preTestFetchChecksums)
  expect(preTestFetchUtilities).toBeGreaterThan(preTestPrepareUtilities)
  expect(preTestPrepareRipgrep).toBeGreaterThanOrEqual(0)
  expect(preTestFetchRipgrep).toBeGreaterThan(preTestPrepareRipgrep)
  expect(String(build[preflight]?.run)).toContain("bun run programs:prepare")
  const script = String(build[prepare]?.run)
  const prepareChecksums = script.indexOf(
    "node packages/coreutils/scripts/prepare-checksum-source.ts",
  )
  const fetchChecksums = script.indexOf(
    "cargo fetch --locked --manifest-path packages/coreutils/crates/checksums/Cargo.toml",
  )
  const prepareUtilities = script.indexOf(
    "node packages/coreutils/scripts/prepare-utilities-source.ts",
  )
  const fetchUtilities = script.indexOf(
    "cargo fetch --locked --manifest-path packages/coreutils/crates/utilities/Cargo.toml",
  )
  const prepareRipgrep = script.indexOf("node packages/ripgrep/scripts/build-rg.ts --prepare-only")
  const fetchRipgrep = script.indexOf(
    "cargo fetch --locked --manifest-path packages/ripgrep/.sources/ripgrep/Cargo.toml",
  )
  expect(prepareChecksums).toBeGreaterThanOrEqual(0)
  expect(fetchChecksums).toBeGreaterThan(prepareChecksums)
  expect(prepareUtilities).toBeGreaterThan(fetchChecksums)
  expect(fetchUtilities).toBeGreaterThan(prepareUtilities)
  expect(prepareRipgrep).toBeGreaterThanOrEqual(0)
  expect(fetchRipgrep).toBeGreaterThan(prepareRipgrep)
  expect(script.indexOf('bun run --cwd "packages/$directory"')).toBeGreaterThan(fetchUtilities)
  expect(script.indexOf('bun run --cwd "packages/$directory"')).toBeGreaterThan(fetchRipgrep)

  const ciWorkflow = workflows.find(({ path }) => path.endsWith("/ci.yml"))?.workflow
  const programSteps = steps(record(record(ciWorkflow?.jobs).programs).steps)
  const ciFetchIndex = programSteps.findIndex(
    (step) => step.name === "Fetch locked Cargo sources for selected program checks",
  )
  const ciReleaseGateFetchIndex = programSteps.findIndex(
    (step) => step.name === "Fetch locked Cargo sources for release-gate program checks",
  )
  const ciUtilitiesFetchIndex = programSteps.findIndex(
    (step) => step.name === "Fetch locked Cargo sources for coreutils utilities",
  )
  const ciChecksumCacheIndex = programSteps.findIndex((step) => step.id === "checksum-cache")
  const ciChecksumDiscardIndex = programSteps.findIndex(
    (step) => step.name === "Discard a generated source restored from a different checksum recipe",
  )
  const ciChecksumFetchIndex = programSteps.findIndex(
    (step) => step.name === "Fetch locked Cargo sources for coreutils checksums",
  )
  const ciSharedChecksIndex = programSteps.findIndex(
    (step) => step.name === "Run shared program checks",
  )
  expect(ciFetchIndex).toBeGreaterThanOrEqual(0)
  expect(ciReleaseGateFetchIndex).toBeGreaterThan(ciFetchIndex)
  expect(ciUtilitiesFetchIndex).toBeGreaterThan(ciFetchIndex)
  expect(ciChecksumCacheIndex).toBeGreaterThan(ciFetchIndex)
  expect(ciChecksumDiscardIndex).toBeGreaterThan(ciChecksumCacheIndex)
  expect(ciChecksumFetchIndex).toBeGreaterThan(ciChecksumDiscardIndex)
  expect(ciSharedChecksIndex).toBeGreaterThan(ciReleaseGateFetchIndex)
  expect(ciSharedChecksIndex).toBeGreaterThan(ciUtilitiesFetchIndex)
  expect(ciSharedChecksIndex).toBeGreaterThan(ciChecksumFetchIndex)
  expect(programSteps[ciFetchIndex]?.if).toBe(
    "needs.artifacts.outputs.programs == 'true' || needs.artifacts.outputs.coreutils == 'true' || needs.artifacts.outputs.checksums == 'true'",
  )
  expect(String(programSteps[ciFetchIndex]?.run)).toContain("cargo fetch --locked")
  expect(programSteps[ciReleaseGateFetchIndex]?.if).toBe(
    "needs.artifacts.outputs.programs == 'true'",
  )
  expect(String(programSteps[ciReleaseGateFetchIndex]?.run)).toContain(
    "cargo fetch --locked --manifest-path packages/sed/Cargo.toml",
  )
  expect(String(programSteps[ciReleaseGateFetchIndex]?.run)).toContain(cratesFetch)
  const sharedRustCache = programSteps.findIndex((step) => step.id === "shared-rust-cache")
  expect(sharedRustCache).toBeGreaterThanOrEqual(0)
  expect(ciReleaseGateFetchIndex).toBeGreaterThan(sharedRustCache)
  expect(String(record(programSteps[sharedRustCache]?.with).key)).toContain("'crates/Cargo.lock'")
  expect(String(programSteps[ciReleaseGateFetchIndex]?.run)).toContain(
    "node packages/ripgrep/scripts/build-rg.ts --prepare-only",
  )
  expect(String(programSteps[ciReleaseGateFetchIndex]?.run)).toContain(
    "cargo fetch --locked --manifest-path packages/ripgrep/.sources/ripgrep/Cargo.toml",
  )
  expect(String(programSteps[ciUtilitiesFetchIndex]?.run)).toContain(
    "node packages/coreutils/scripts/prepare-utilities-source.ts",
  )
  expect(String(programSteps[ciUtilitiesFetchIndex]?.run)).toContain(
    "cargo fetch --locked --manifest-path packages/coreutils/crates/utilities/Cargo.toml",
  )
  expect(programSteps[ciChecksumFetchIndex]?.if).toBe(
    "needs.artifacts.outputs.programs == 'true' || needs.artifacts.outputs.checksums == 'true' || needs.artifacts.outputs.coreutils == 'true'",
  )
  expect(String(programSteps[ciChecksumFetchIndex]?.run)).toContain(
    "node packages/coreutils/scripts/prepare-checksum-source.ts",
  )
  expect(String(programSteps[ciChecksumFetchIndex]?.run)).toContain(
    "cargo fetch --locked --manifest-path packages/coreutils/crates/checksums/Cargo.toml",
  )
  expect(
    programSteps.filter((step) =>
      String(step.run ?? "").includes("packages/coreutils/scripts/prepare-checksum-source.ts"),
    ),
  ).toHaveLength(1)
})

test("program qualification requires and uploads the named Wasm evidence", () => {
  const build = steps(record(programReleaseJobs().release).steps)
  const qualifier = build.findIndex((step) => step.id === "closure")
  const upload = build.findIndex(
    (step) =>
      step.uses === "actions/upload-artifact@v4" &&
      String(record(step.with).name).startsWith("program-named-"),
  )
  expect(qualifier).toBeGreaterThanOrEqual(0)
  expect(upload).toBeGreaterThan(qualifier)
  expect(build[qualifier]?.run).toContain('--named-programs-dir "$named_programs"')
  expect(build[upload]?.if).toBe("steps.closure.outputs.named == 'true'")
  expect(record(build[upload]?.with)["if-no-files-found"]).toBe("error")
})

function npmClosureFixture(cwd: string) {
  const directory = ".build/program-release/npm"
  const archive = "waffle-os-base-0.0.24.tgz"
  const receipt = "program-release-manifest.json"
  const receiptBytes = JSON.stringify({ packages: [{ filename: archive }] }) + "\n"
  mkdirSync(join(cwd, directory), { recursive: true })
  writeFileSync(join(cwd, directory, receipt), receiptBytes)
  writeFileSync(join(cwd, directory, archive), "packed program")
  writeFileSync(join(cwd, directory, "SHA256SUMS"), "archive checksum\n")
  const digest = execFileSync("sha256sum", [join(cwd, directory, receipt)], {
    encoding: "utf8",
  }).split(" ")[0]!
  return { directory, archive, receipt, receiptBytes, digest }
}

function traceTail(cwd: string): string {
  const trace = join(cwd, "release-trace.log")
  try {
    return (
      readFileSync(trace, "utf8").trimEnd().split("\n").slice(-80).join("\n") ||
      "(trace unavailable)"
    )
  } catch {
    return "(trace unavailable)"
  }
}

function processSnapshot(rootPid: number): string {
  let ps
  try {
    ps = Bun.spawnSync(["ps", "-ww", "-eo", "pid,ppid,pgid,stat,etime,command"], {
      timeout: 250,
      killSignal: "SIGKILL",
    })
  } catch (error) {
    return `process snapshot failed: ${error}`
  }
  if (!ps.success) return `process snapshot failed (ps: ${ps.signalCode ?? ps.exitCode})`
  const [header, ...rows] = ps.stdout.toString().trimEnd().split("\n")
  const processes = rows.map((line) => {
    const [pid, ppid] = line.trim().split(/\s+/, 2)
    return { pid: Number(pid), ppid: Number(ppid), line }
  })
  const children = new Map<number, number[]>()
  for (const { pid, ppid } of processes) {
    const siblings = children.get(ppid)
    if (siblings) siblings.push(pid)
    else children.set(ppid, [pid])
  }
  const pids = new Set([rootPid])
  for (const pid of pids) {
    for (const child of children.get(pid) ?? []) pids.add(child)
  }
  const owned = processes.filter(({ pid }) => pids.has(pid))
  if (!owned.length) return "(release shell and descendants absent from process snapshot)"
  return [header].concat(owned.map(({ line }) => line)).join("\n")
}

class ReleaseShellTimeoutError extends Error {}

async function releaseShell(
  command: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
) {
  const { BASH_ENV: _bashEnv, ...env } = options.env
  const prefix = `exec 9>>"$RELEASE_TRACE"
BASH_XTRACEFD=9
PS4='+ \${EPOCHREALTIME} \${BASH_SOURCE}:\${LINENO}: '
set -x
`
  let state = "(process state unavailable)"
  const script = join(options.cwd, "release-step.sh")
  const trace = join(options.cwd, "release-trace.log")
  writeFileSync(trace, "")
  writeFileSync(script, prefix + command[2])
  const child = startOwned(["bash", script], {
    cwd: options.cwd,
    env: { ...env, RELEASE_TRACE: trace, TMPDIR: options.cwd },
    output: "pipe",
    timeoutMs: options.timeoutMs ?? 20_000,
    onDeadline: () => {
      state = processSnapshot(child.pid)
    },
  })
  const result = await child.result
  if (result.timedOut)
    throw new ReleaseShellTimeoutError(
      `Release shell timed out.\nProcess state:\n${state}\nTrace tail:\n${traceTail(options.cwd)}\nStderr:\n${result.stderr}`,
    )
  return result
}

test("release shell reports startup stalls and retires descendants", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "waffle-release-stall-"))
  try {
    const pidFile = join(cwd, "child.pid")
    let failure = ""
    try {
      await releaseShell(
        ["bash", "-c", `sleep 300 & printf '%s %s\\n' "$$" "$!" > "${pidFile}"; wait`],
        {
          cwd,
          env: { ...process.env, BASH_ENV: "/nonexistent" },
          timeoutMs: 500,
        },
      )
    } catch (error) {
      failure = String(error)
    }
    const [shellPid, pid] = readFileSync(pidFile, "utf8").trim().split(" ").map(Number)
    if (!shellPid || !pid) throw new Error("Missing release fixture PIDs")
    expect(() => process.kill(pid, 0)).toThrow()
    const [state, trace] = failure.split("\nProcess state:\n")[1]?.split("\nTrace tail:\n") ?? []
    expect(state ?? "").toMatch(new RegExp(`^\\s*${pid}\\s+${shellPid}\\s+.* sleep 300$`, "m"))
    expect(trace?.split("\nStderr:\n")[0] ?? "").toMatch(
      /^\++ \d+\.\d+ .*\/release-step\.sh:\d+: sleep 300$/m,
    )
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}, 15_000)

test("program release publishes source assets first and resumes safely across release pages", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "waffle-source-first-release-"))
  try {
    const assetsDir = join(cwd, ".build/program-release/assets")
    const npm = npmClosureFixture(cwd)
    mkdirSync(assetsDir, { recursive: true })
    const sourceFile = `waffle-os-base-source-${"a".repeat(64)}.tar.gz`
    writeFileSync(join(assetsDir, sourceFile), "source-archive-bytes\n")
    const sourceHash = execFileSync("sha256sum", [join(assetsDir, sourceFile)], {
      encoding: "utf8",
    })
      .trim()
      .split(/\s+/)[0]!
    writeFileSync(join(assetsDir, "SOURCE-SHA256SUMS"), `${sourceHash}  ${sourceFile}\n`)
    writeFileSync(
      join(assetsDir, "program-release.json"),
      JSON.stringify({
        schema: "waffle-program-release/3",
        licenseGate: { schema: "waffle-license-gate/1", verified: true },
        sourceCommit: "b".repeat(40),
        tag: "programs-v0.0.24",
        tagState: "tagged",
        dirty: false,
        packages: [{ correspondingSource: { filename: sourceFile, sha256: "a".repeat(64) } }],
      }),
    )

    const ghFixture = `
gh() {
  if [ "$1 $2 $3 $4" = 'api --paginate --slurp repos/waffle-computer/kernel/releases?per_page=100' ]; then
    printf '%s\\n' '[[{"tag_name":"other-tag","id":6,"draft":false}],[{"tag_name":"programs-v0.0.24","id":24,"draft":false,"body":"<!-- waffle-npm-receipt-sha256=${npm.digest} -->","assets":[{"id":120,"name":"${sourceFile}","state":"uploaded","size":21},{"id":121,"name":"SOURCE-SHA256SUMS","state":"uploaded","size":80},{"id":125,"name":"${npm.receipt}","state":"uploaded","size":20}]}]]'
    return
  fi
  if [ "$1 $2 $3 $4" = 'api -H Accept: application/octet-stream repos/waffle-computer/kernel/releases/assets/120' ]; then
    cat "${join(assetsDir, sourceFile)}"
    return
  fi
  if [ "$1 $2 $3 $4" = 'api -H Accept: application/octet-stream repos/waffle-computer/kernel/releases/assets/121' ]; then
    cat "${join(assetsDir, "SOURCE-SHA256SUMS")}"
    return
  fi
  if [ "$1 $2 $3 $4" = 'api -H Accept: application/octet-stream repos/waffle-computer/kernel/releases/assets/125' ]; then
    cat "${npm.directory}/${npm.receipt}"
    return
  fi
  if [ "$1 $2 $3" = 'api --method PATCH' ]; then
    return
  fi
  return 1
}`
    const result = await releaseShell(
      [
        "bash",
        "-c",
        ghFixture + "\n" + programReleaseStep("Publish corresponding-source assets first"),
      ],
      {
        cwd,
        env: {
          ...process.env,
          SOURCE_COMMIT: "b".repeat(40),
          STAGED_NPM_SHA256: npm.digest,
          RELEASE_TAG: "programs-v0.0.24",
          GITHUB_REPOSITORY: "waffle-computer/kernel",
          GITHUB_OUTPUT: join(cwd, "outputs"),
        },
      },
    )
    expect(result.exitCode, result.stderr).toBe(0)
    expect(readFileSync(join(cwd, ".build/program-release/existing-receipt.json"), "utf8")).toBe(
      npm.receiptBytes,
    )
    expect(readFileSync(join(cwd, "outputs"), "utf8")).toContain("release_id=24\n")

    // Verify tampered uploaded source asset fails closed before npm publish.
    const tamperedGh = ghFixture.replace(
      `cat "${join(assetsDir, sourceFile)}"`,
      `printf 'tampered-bytes\\n'`,
    )
    const tampered = await releaseShell(
      [
        "bash",
        "-c",
        tamperedGh + "\n" + programReleaseStep("Publish corresponding-source assets first"),
      ],
      {
        cwd,
        env: {
          ...process.env,
          SOURCE_COMMIT: "b".repeat(40),
          STAGED_NPM_SHA256: npm.digest,
          RELEASE_TAG: "programs-v0.0.24",
          GITHUB_REPOSITORY: "waffle-computer/kernel",
          GITHUB_OUTPUT: join(cwd, "outputs-tampered"),
        },
      },
    )
    expect(tampered.exitCode).not.toBe(0)
    expect(tampered.stderr).toContain("Existing uploaded source asset differs")
  } catch (error) {
    if (error instanceof ReleaseShellTimeoutError) throw error
    throw new Error(`Release test failed.\nTrace tail:\n${traceTail(cwd)}`, { cause: error })
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}, 60_000)

test("source-first release handles starter cleanup, publishes draft, and keeps source assets beside npm receipt", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "waffle-source-resume-"))
  try {
    const assetsDir = join(cwd, ".build/program-release/assets")
    const npm = npmClosureFixture(cwd)
    mkdirSync(assetsDir, { recursive: true })
    const sourceFile = `waffle-os-base-source-${"c".repeat(64)}.tar.gz`
    writeFileSync(join(assetsDir, sourceFile), "source-archive\n")
    const sourceHash = execFileSync("sha256sum", [join(assetsDir, sourceFile)], {
      encoding: "utf8",
    })
      .trim()
      .split(/\s+/)[0]!
    writeFileSync(join(assetsDir, "SOURCE-SHA256SUMS"), `${sourceHash}  ${sourceFile}\n`)
    writeFileSync(
      join(assetsDir, "program-release.json"),
      JSON.stringify({
        schema: "waffle-program-release/3",
        licenseGate: { schema: "waffle-license-gate/1", verified: true },
        sourceCommit: "d".repeat(40),
        tag: "programs-v0.0.24",
        tagState: "tagged",
        dirty: false,
        packages: [{ correspondingSource: { filename: sourceFile, sha256: "c".repeat(64) } }],
      }),
    )

    const output = join(cwd, "outputs")
    const env = {
      ...process.env,
      SOURCE_COMMIT: "d".repeat(40),
      STAGED_NPM_SHA256: npm.digest,
      RELEASE_TAG: "programs-v0.0.24",
      GITHUB_REPOSITORY: "waffle-computer/kernel",
      GITHUB_OUTPUT: output,
    }
    const starterReceipt = { id: 125, name: npm.receipt, state: "starter", size: 0 }
    const starterSource = { id: 120, name: sourceFile, state: "starter", size: 0 }
    const releaseObj = {
      tag_name: env.RELEASE_TAG,
      id: 24,
      draft: true,
      body: `<!-- waffle-npm-receipt-sha256=${npm.digest} -->\n`,
      assets: [starterSource, starterReceipt],
    }

    const resume = await releaseShell(
      [
        "bash",
        "-c",
        `gh() {
  printf '%s\\n' "$*" >&2
  if [ "$1 $2 $3 $4" = 'api --paginate --slurp repos/waffle-computer/kernel/releases?per_page=100' ]; then
    printf '%s\\n' "$RELEASES"
  fi
}\n` + programReleaseStep("Publish corresponding-source assets first"),
      ],
      { cwd, env: { ...env, RELEASES: JSON.stringify([[releaseObj]]) } },
    )
    expect(resume.exitCode, resume.stderr).toBe(0)
    const calls = resume.stderr.split("\n").filter(Boolean)
    expect(calls).toContain("api --method DELETE repos/waffle-computer/kernel/releases/assets/120")
    expect(calls).toContain(
      `release upload programs-v0.0.24 .build/program-release/assets/${sourceFile} .build/program-release/assets/SOURCE-SHA256SUMS`,
    )
    expect(calls).toContain("api --method PATCH repos/waffle-computer/kernel/releases/24 -F draft=false")
    expect(readFileSync(output, "utf8")).toContain("release_id=24\n")
    expect(calls).not.toContain("api --method DELETE repos/waffle-computer/kernel/releases/assets/125")

    // Attaching the npm closure receipt removes only the verified starter receipt and keeps source assets intact.
    const sourceSumsSha = execFileSync("sha256sum", [join(assetsDir, "SOURCE-SHA256SUMS")], {
      encoding: "utf8",
    })
      .trim()
      .split(/\s+/)[0]!
    const attach = await releaseShell(
      [
        "bash",
        "-c",
        `gh() {
  printf '%s\\n' "$*" >&2
  if [ "$*" = 'api repos/waffle-computer/kernel/releases/24' ]; then
    printf '%s\\n' "$CURRENT_RELEASE"
  fi
  if [ "$1 $2" = 'release download' ]; then
    cp "${npm.directory}/$5" "$7/$5"
  fi
}\n` + programReleaseStep("Attach and verify the npm closure assets"),
      ],
      {
        cwd,
        env: {
          ...env,
          RELEASE_ID: "24",
          CURRENT_RELEASE: JSON.stringify({
            ...releaseObj,
            draft: false,
            body: `<!-- waffle-source-release-sha256=${sourceSumsSha} -->`,
            assets: [
              { id: 200, name: sourceFile, state: "uploaded", size: 15 },
              { id: 201, name: "SOURCE-SHA256SUMS", state: "uploaded", size: 80 },
              starterReceipt,
            ],
          }),
        },
      },
    )
    expect(attach.exitCode, attach.stderr).toBe(0)
    const attachCalls = attach.stderr.split("\n").filter(Boolean)
    expect(attachCalls).toContain("api --method DELETE repos/waffle-computer/kernel/releases/assets/125")
    expect(attachCalls).not.toContain(
      "api --method DELETE repos/waffle-computer/kernel/releases/assets/200",
    )
    for (const file of [npm.archive, npm.receipt, "SHA256SUMS"])
      expect(attachCalls).toContain(`release upload ${env.RELEASE_TAG} ${npm.directory}/${file}`)
  } catch (error) {
    if (error instanceof ReleaseShellTimeoutError) throw error
    throw new Error(`Release test failed.\nTrace tail:\n${traceTail(cwd)}`, { cause: error })
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}, 60_000)

test("program release rejects a source tag with a different publisher or release gate before publishing", () => {
  const cwd = mkdtempSync(join(tmpdir(), "waffle-publisher-version-"))
  try {
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim()
    git("init", "-q")
    mkdirSync(join(cwd, "scripts"))
    mkdirSync(join(cwd, "tools"))
    const trackedFiles = [
      "scripts/publish-programs-npm.ts",
      "tools/program-spdx.ts",
      "tools/program-license-closure.ts",
      "tools/program-source-archive.ts",
    ]
    const commit = (label: string) => {
      for (const rel of trackedFiles) writeFileSync(join(cwd, rel), label + "\n")
      git("add", ...trackedFiles)
      git("-c", "user.name=fixture", "-c", "user.email=fixture@invalid", "commit", "-qm", label)
      return git("rev-parse", "HEAD")
    }
    const old = commit("old publisher")
    const workflow = commit("current publisher")
    const run = () =>
      Bun.spawnSync(
        ["bash", "-c", programReleaseStep("Verify the tag uses the workflow publisher")],
        {
          cwd,
          env: { ...process.env, GITHUB_WORKFLOW_SHA: workflow },
        },
      )
    expect(run().exitCode).toBe(0)
    git("checkout", "--detach", old)
    const result = run()
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr.toString()).toContain("same npm publisher and release gate")
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
const safeActions = new Set([
  "actions/cache",
  "actions/cache/restore",
  "actions/cache/save",
  "actions/checkout",
  "actions/download-artifact",
  "actions/upload-artifact",
  "changesets/action/publish",
  "dorny/paths-filter",
  "dtolnay/rust-toolchain",
  "actions/attest",
])

test("new remote CI actions must be audited for implicit release downloads", () => {
  for (const path of workflowFiles(join(root, ".github"))) {
    const source = readFileSync(path, "utf8")
    const actions = source.matchAll(/uses:\s*([^\s@]+)@[^\s]+/g)
    for (const match of actions)
      expect(safeActions.has(match[1] ?? ""), `${path}: ${match[1]}`).toBe(true)
  }
})

function verifyShellDownloads(path: string, list: Record<string, unknown>[]) {
  for (const step of list) {
    if (typeof step.run !== "string") continue
    const expanded = step.run + JSON.stringify(step.env ?? {})
    if (/releases\/download\//.test(expanded)) expect(step.run, path).not.toMatch(/\b(curl|wget)\b/)
  }
}

function verifyJob(path: string, job: Record<string, unknown>) {
  if (!job.steps) return
  const list = steps(job.steps)
  const cache = list.findIndex((step) => step.uses === "./.github/actions/release-downloads")
  const consumers = list.flatMap((step, index) =>
    /^\.\/\.github\/actions\/(setup-tools|program-optimizer|rust-build-cache|setup-wasmtime)$/.test(
      String(step.uses),
    )
      ? [index]
      : [],
  )
  if (cache >= 0) {
    const saved = list.at(-1)
    expect(saved?.uses).toBe("./.github/actions/save-release-downloads")
    expect(saved?.if).toBe("success() && env.CI_RELEASE_CACHE_INITIAL != ''")
  }
  for (const index of consumers) {
    expect(cache, `${path}: cache before ${list[index]?.uses}`).toBeGreaterThanOrEqual(0)
    expect(cache).toBeLessThan(index)
  }
  verifyShellDownloads(path, list)
}

test("every download consumer restores release bytes before bootstrap and has a job token", () => {
  for (const { path, workflow } of workflows) {
    expect(record(workflow.env).GITHUB_TOKEN, path).toBe("${{ github.token }}")
    for (const value of Object.values(record(workflow.jobs))) verifyJob(path, record(value))
  }
})

test("local download actions cannot bypass the shared transport with a multiline curl", () => {
  for (const path of workflowFiles(join(root, ".github/actions"))) {
    const action = record(YAML.parse(readFileSync(path, "utf8")))
    verifyShellDownloads(path, steps(record(action.runs).steps))
  }
})

test("release cache saves an asset inventory only when new complete assets arrived", () => {
  const action = record(
    YAML.parse(readFileSync(join(root, ".github/actions/release-downloads/action.yml"), "utf8")),
  )
  const cache = steps(record(action.runs).steps).find((step) =>
    String(step.uses).startsWith("actions/cache/restore@"),
  )
  const inputs = record(cache?.with)
  expect(inputs.path).toBe("${{ runner.temp }}/github-release-assets")
  expect(String(inputs.key)).toContain("${{ github.job }}")
  expect(String(inputs["restore-keys"])).toContain("${{ github.job }}-")
  const saved = record(
    YAML.parse(
      readFileSync(join(root, ".github/actions/save-release-downloads/action.yml"), "utf8"),
    ),
  )
  const save = steps(record(saved.runs).steps).find((step) =>
    String(step.uses).startsWith("actions/cache/save@"),
  )
  expect(save?.if).toBe("steps.inventory.outputs.changed == 'true'")
  expect(String(record(save?.with).key)).toContain("${{ steps.inventory.outputs.inventory }}")
  expect(String(record(save?.with).key)).not.toMatch(/run_id|run_attempt/)
})

test("indirect native and package downloads enter the shared transport", () => {
  for (const path of [
    "packages/waffle-relay/scripts/stage-server.ts",
    "packages/jq/scripts/build-jq.ts",
    "packages/git-wasi/scripts/build-git-wasi.ts",
    "scripts/program-release.ts",
    "scripts/program-rebind.ts",
    "tools/ci-standards-tools.ts",
    "tools/wasi-libc-install.ts",
  ]) {
    const source = readFileSync(join(root, path), "utf8")
    expect(source, path).toContain("releaseDownload")
    expect(source, path).not.toMatch(
      /await fetch\((?:url|sourceLock\.upstream\.archive)|execFileSync\("curl"/,
    )
  }
  expect(readFileSync(join(root, "tools/wasi-libc-install.ts"), "utf8")).not.toMatch(/\bfetch\(/)
  const libcBuilder = readFileSync(join(root, "packages/waffle/scripts/build-wasi-libc.sh"), "utf8")
  expect(libcBuilder).toContain("wasi-libc-install")
  expect(libcBuilder).not.toMatch(/\bcurl\b/)
  expect(readFileSync(join(root, "tools/ci-standards-tools.ts"), "utf8")).not.toMatch(/\bfetch\(/)
  const ciWorkflow = workflows.find(({ path }) => path.endsWith("/ci.yml"))?.workflow
  const coreSteps = steps(record(record(ciWorkflow?.jobs).core).steps)
  const releaseCacheIndex = coreSteps.findIndex(
    (step) => step.uses === "./.github/actions/release-downloads",
  )
  const installIndex = coreSteps.findIndex(
    (step) => step.run === "bun install --frozen-lockfile --ignore-scripts",
  )
  const provisionRequiredIndex = coreSteps.findIndex((step) =>
    String(step.run ?? "").includes("tools/ci-standards-tools.ts structure-lint actionlint"),
  )
  const qualityIndex = coreSteps.findIndex(
    (step) => step.run === "bun run --cwd packages/waffle quality",
  )
  const actionlintIndex = coreSteps.findIndex((step) => step.name === "Check GitHub workflows")
  const codequalityStep = coreSteps.find((step) => step.id === "codequality")
  expect(releaseCacheIndex).toBeGreaterThanOrEqual(0)
  expect(provisionRequiredIndex).toBeGreaterThan(installIndex)
  expect(provisionRequiredIndex).toBeLessThan(qualityIndex)
  expect(provisionRequiredIndex).toBeLessThan(actionlintIndex)
  expect(String(codequalityStep?.run ?? "")).toContain("tools/ci-standards-tools.ts cccc")
  for (const path of ["bun.lock", "site/bun.lock"]) {
    const lock = readFileSync(join(root, path), "utf8")
    expect(lock, path).not.toMatch(/https:\/\/github\.com\/[^"\s]+\/releases\/download\//)
  }
})
