// A program family's index imports each program's staged receipt (`#prepared/<name>`), so it loads
// only once the whole family is staged. Every CI step that loads an index, directly or through
// another package such as base, runs after the step that stages the family's last programs.
import { standardsPublisher } from "./ci-static-commands.ts"
import { launchedFiles, SCRIPT_FILE, tracked } from "./ci-script-files.ts"
import { YAML } from "bun"
import { expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))

/** The Programs step after which every program of the family is staged on a staged-cache miss. */
const programsStaging: Readonly<Record<string, string>> = {
  awk: "Build awk",
  coreutils: "Build remaining coreutils",
  diffutils: "Build diffutils",
  findutils: "Build and populate staged findutils snapshot",
  "git-wasi": "Build git-wasi",
  grep: "Build and qualify grep and ripgrep",
  jq: "Build jq",
  ripgrep: "Build ripgrep",
  sed: "Build sed",
  tar: "Build tar",
}

/** Per job, the step that stages each family it loads. A job not listed loads no family index. */
const stagingSteps: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  programs: programsStaging,
  "browser-webkit": { python: "Build CPython test assets on a cache miss" },
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error("Expected mapping")
  return value
}
function list(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error("Expected steps")
  return value.map(record)
}

const workflow = record(YAML.parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")))
const jobs = record(workflow.jobs)

function manifest(directory: string): Record<string, unknown> {
  const path = join(root, directory, "package.json")
  return tracked.has(join(directory, "package.json"))
    ? record(JSON.parse(readFileSync(path, "utf8")))
    : {}
}

/** Workspace package directories by package name. */
const packageDirectories = new Map(
  readdirSync(join(root, "packages")).flatMap((entry): [string, string][] => {
    const name = manifest(`packages/${entry}`).name
    return typeof name === "string" ? [[name, `packages/${entry}`]] : []
  }),
)

/** Families whose index imports staged receipts, by the index's path. */
const stagedFamilyIndexes = new Map(
  Array.from(packageDirectories.values()).flatMap((directory): [string, string][] => {
    const index = `${directory}/src/index.ts`
    const path = join(root, index)
    if (!tracked.has(index) || !readFileSync(path, "utf8").includes('from "#prepared/')) return []
    return [[index, directory.slice("packages/".length)]]
  }),
)

const transpiler = new Bun.Transpiler({ loader: "ts" })

/** The file an import resolves to, relative to the root, when it is workspace source. */
function resolveImport(from: string, specifier: string): string | undefined {
  if (specifier.startsWith(".")) {
    const base = join(dirname(from), specifier)
    const candidates = [base, base.replace(/\.js$/, ".ts"), `${base}.ts`, `${base}/index.ts`]
    return candidates.find((path) => SCRIPT_FILE.test(path) && tracked.has(path))
  }
  const name = specifier.split("/", specifier.startsWith("@") ? 2 : 1).join("/")
  const directory = packageDirectories.get(name)
  if (!directory) return
  // Resolve as a package self-reference. Some workspaces have no link in the root node_modules.
  const target = relative(root, Bun.resolveSync(specifier, join(root, directory)))
  return SCRIPT_FILE.test(target) && tracked.has(target) ? target : undefined
}

/** The staged families whose index `files` load, following workspace source imports. */
function familiesLoaded(files: readonly string[]): Set<string> {
  const families = new Set<string>()
  const seen = new Set<string>()
  const pending = Array.from(files)
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (seen.has(file) || file.includes("node_modules/") || file.includes("/dist/")) continue
    seen.add(file)
    const family = stagedFamilyIndexes.get(file)
    if (family) families.add(family)
    for (const { path } of transpiler.scanImports(readFileSync(join(root, file), "utf8"))) {
      const target = resolveImport(file, path)
      if (target) pending.push(target)
    }
  }
  return families
}

const selectors: Readonly<Record<string, string>> = {
  grep: "search",
  ripgrep: "search",
  "git-wasi": "git_wasi",
  python: "python_browser",
}
const selected = (flag: string) => `needs.artifacts.outputs.${flag} == 'true'`
const acceptance = selected("family_acceptance")
const acceptanceFamilies = new Set(["coreutils", "findutils", "search", "sed"])

type Step = Record<string, unknown>

function selects(steps: readonly Step[], index: number, flag: string) {
  const condition = steps[index]!.if
  if (condition === selected(flag)) return true
  // ci-paths.test.ts runs the workflow's selector for these two implications.
  if (flag === "coreutils" && condition === selected("checksums")) return true
  if (!acceptanceFamilies.has(flag)) return false
  if (condition === acceptance) return true
  if (condition !== "steps.family-playwright-cache.outcome == 'success'") return false
  return steps
    .slice(0, index)
    .some((step) => step.id === "family-playwright-cache" && step.if === acceptance)
}

function stagingProblem(steps: readonly Step[], index: number, family: string, buildName?: string) {
  const build = steps.findIndex((step) => step.name === buildName)
  if (!buildName || build < 0 || index < build || (index === build && family !== "grep"))
    return `loads the ${family} index before it is staged`
  const flag = selectors[family] ?? family
  if (!selects(steps, index, flag)) return `can load ${family} without selecting ${flag}`
  const stage = steps[build]!
  if (!stage.run || stage["continue-on-error"]) return `cannot rely on "${buildName}" succeeding`
  if (family === "grep") {
    if (stage.if !== selected(flag) || !String(stage.run).startsWith("bun run programs:grep\n"))
      return "must build grep first under the search condition"
    return
  }
  const cache = family === "python" ? "python-assets" : `${family}-staged`
  const hit = `steps.${cache}.outputs.cache-hit`
  const restoreFlag = family === "findutils" ? "xargs_or_echo" : flag
  const lookup = steps.findIndex((step) => step.id === cache)
  const restore = steps[lookup]
  if (
    !restore ||
    lookup >= build ||
    restore.if !== selected(restoreFlag) ||
    restore["continue-on-error"] ||
    restore.uses !== "actions/cache/restore@v4"
  )
    return `cannot rely on the ${cache} restore`
  if (stage.if !== `${selected(flag)} && ${hit} != 'true'`)
    return `may skip "${buildName}" on a cache miss`
  if (family === "python") return
  const verify = `Verify and restore staged ${family} snapshot`
  const step = steps.slice(lookup + 1, build).find((item) => item.name === verify)
  if (
    !step?.run ||
    step["continue-on-error"] ||
    step.if !== `${selected(restoreFlag)} && ${hit} == 'true'`
  )
    return `cannot rely on "${verify}" on a cache hit`
}

function checkEnvironment(scope: Step) {
  if (scope.defaults) throw new Error("Set shell and working-directory directly on CI steps")
  const env = record(scope.env ?? {})
  if (env.NODE_OPTIONS !== undefined || env.BUN_OPTIONS !== undefined)
    throw new Error("Use a literal entry instead of NODE_OPTIONS or BUN_OPTIONS")
}

const MAX_ACTION_DEPTH = 8

function stepFiles(step: Step, depth = 0): string[] {
  checkEnvironment(step)
  if (typeof step.uses === "string" && step.uses.startsWith("./")) {
    const path = join(step.uses, "action.yml")
    if (!tracked.has(path)) throw new Error(`Cannot resolve ${step.uses}`)
    const action = record(YAML.parse(readFileSync(join(root, path), "utf8")))
    const runs = record(action.runs)
    if (depth > MAX_ACTION_DEPTH || runs.using !== "composite")
      throw new Error(`Cannot resolve ${step.uses}`)
    return list(runs.steps).flatMap((child) => stepFiles(child, depth + 1))
  }
  if (step.shell && step.shell !== "bash") throw new Error(`Use bash instead of ${step.shell}`)
  if (typeof step.run !== "string") return []
  const publisher = record(step.env ?? {}).STANDARDS_CLI
  const source = publisher === standardsPublisher ? standardsPublisher : ""
  return launchedFiles(step.run, String(step["working-directory"] ?? "."), { source })
}

function stepLoads(jobName: string, steps: readonly Step[], index: number) {
  const step = steps[index]!
  const label = `${jobName}: "${step.name ?? step.uses ?? step.run}"`
  try {
    const problems = []
    for (const family of familiesLoaded(stepFiles(step))) {
      const problem = stagingProblem(steps, index, family, stagingSteps[jobName]?.[family])
      if (problem) problems.push(`${label} ${problem}`)
    }
    return problems
  } catch (error) {
    return [`${label}: ${error}`]
  }
}

function unstagedLoads(jobName: string, steps = list(record(jobs[jobName]).steps)): string[] {
  return steps.flatMap((_, index) => stepLoads(jobName, steps, index))
}

test("the step scan follows package scripts and package imports to the family indexes", () => {
  const loads = (script: string) => Array.from(familiesLoaded(launchedFiles(script, ".")))
  expect(loads("bun run --cwd packages/coreutils test:echo:wasi")).toEqual(["coreutils"])
  expect(loads("bun test tools/family-metadata.test.ts").toSorted()).toEqual(
    ["coreutils", "findutils", "grep", "ripgrep", "sed"].toSorted(),
  )
  expect(loads("node --test tools/program-family-manifest.test.ts").length).toBe(5)
  expect(loads("bun run programs:gh")).toEqual([])
  const staged = Object.values(stagingSteps).flatMap((families) => Object.keys(families))
  expect(staged.toSorted()).toEqual(Array.from(stagedFamilyIndexes.values()).toSorted())
})

test("Python's install export loads the staged index but its payload export does not", () => {
  const caller = "packages/python/test/qualification.ts"
  const install = "packages/python/src/install.ts"
  const payload = "packages/python/src/python-payload.ts"
  expect(resolveImport(caller, "@waffle-os/python/install")).toBe(install)
  expect(resolveImport(caller, "@waffle-os/python/payload")).toBe(payload)
  const early = (file: string) =>
    unstagedLoads("browser-webkit", [{ name: "Early", run: `bun ${file}` }])
  expect(early(install)).toEqual([
    'browser-webkit: "Early" loads the python index before it is staged',
  ])
  expect(early(payload)).toEqual([])
})

test("every CI step that loads a family index runs after the family is staged", () => {
  for (const [job, families] of Object.entries(stagingSteps)) {
    const names = list(record(jobs[job]).steps).map((step) => String(step.name ?? ""))
    for (const step of Object.values(families)) expect(names, `${job}: ${step}`).toContain(step)
  }
  checkEnvironment(workflow)
  for (const path of tracked) {
    if (!/(^|\/)bunfig\.toml$/.test(path)) continue
    const config = record(Bun.TOML.parse(readFileSync(join(root, path), "utf8")))
    expect(config.preload, path).toBeUndefined()
    expect(record(config.test ?? {}).preload, path).toBeUndefined()
  }
  for (const [job, value] of Object.entries(jobs)) {
    const config = record(value)
    checkEnvironment(config)
    expect(config.uses, job).toBeUndefined()
    if (stagingSteps[job])
      expect(String(config.if)).not.toMatch(/(?:always|failure|cancelled)\s*\(/i)
    expect(unstagedLoads(job)).toEqual([])
  }
})

const echoTest = "bun test packages/coreutils/tests/echo-wasi.test.ts"
const programSteps = list(record(jobs.programs).steps)

test("a quoted entry before staging is still a family load", () => {
  const early = { name: "Early echo", run: 'bun test "packages/coreutils/tests/echo-wasi.test.ts"' }
  expect(unstagedLoads("programs", [early])).toContain(
    'programs: "Early echo" loads the coreutils index before it is staged',
  )
})

test("a later step can run without the coreutils build or restore", () => {
  const late = { name: "Late echo", if: "needs.artifacts.outputs.sed == 'true'", run: echoTest }
  expect(unstagedLoads("programs", programSteps.concat(late))).toContain(
    'programs: "Late echo" can load coreutils without selecting coreutils',
  )
})

test("a missing package script cannot prove a step loads no families", () => {
  expect(() => launchedFiles("bun run no-such-script", ".")).toThrow("no-such-script")
})

test("shell syntax and forwarded test arguments cannot hide a family", () => {
  const file = "packages/coreutils/tests/echo-wasi.test.ts"
  for (const command of [
    `"bun" test '${file}'`,
    `b\\un test ${file}`,
    `result=$(${echoTest})`,
    `echo x | ${echoTest} &`,
    `node "$GITHUB_WORKSPACE/${file}"`,
    `bun run programs:tools -- ${file}`,
    `bun run programs:tools -- --timings=.build/timings.json --update-timings ${file}`,
    "bun test ./packages/coreutils/tests",
  ])
    expect(launchedFiles(command, "."), command).toContain(file)
  expect(launchedFiles("bun test ./packages/coreutils/tests", ".")).not.toContain(
    "packages/coreutils/tests/helpers/checksum-regressions.ts",
  )
})

test("unsupported commands and unresolved targets name the offending step", () => {
  for (const run of [
    'node "$TOOL"',
    'node --disable-warning=ExperimentalWarning -e "$CODE"',
    'timeout 240 node "$STANDARDS_CLI" report',
    "bash scripts/with-build-cache.sh bun test",
    "node tools/missing.ts",
    "node --test missing.test.ts",
    "bun test tools/family-metadata.test.ts missing.test.ts",
    "bun test",
    "node -",
    "bun < script.ts",
    "bun --cwd packages/coreutils test",
    "bun run --filter @waffle-os/coreutils test",
    "bun run --cwd ../outside test",
    "bun run --cwd packages/coreutils missing",
    'bun -e "$CODE"',
    "bun -e 'import \"@waffle-os/coreutils\"'",
    "node --import=./tools/family-metadata.test.ts tools/family-browser.ts",
    "bun -r./tools/family-metadata.test.ts tools/family-browser.ts",
    'echo "NODE_OPTIONS=--import ./tools/family-metadata.test.ts" >> "$GITHUB_ENV"',
    "bun run --cwd packages/git/node_modules/missing prepare",
    "bun x playwright test",
    "npm test",
    'bash scripts/with-build-cache.sh "$BUN" test',
    "bash -ec 'bun run test'",
    "env -S 'bun test'",
    "xargs bun < files",
    'eval "$cmd"',
    "alias run='bun test'",
    "trap 'bun run test' EXIT",
    'source "$script"',
    "f() { cd packages/grep; }; f; bun run test",
    'cd "$RUNNER_TEMP" && bun run test',
    "if true; then cd packages/grep; fi; bun run test",
    `if true; then ${echoTest}`,
  ]) {
    const problems = unstagedLoads("programs", [{ name: "Unresolved", run }])
    expect(problems, run).toHaveLength(1)
    expect(problems[0], run).toContain('programs: "Unresolved": Error: Cannot resolve')
  }
})

test("both cache paths must succeed before a load", () => {
  const load = { name: "Echo", if: selected("coreutils"), run: echoTest }
  const steps = programSteps.concat(load)
  const index = steps.length - 1
  expect(stepLoads("programs", steps, index)).toEqual([])
  for (const name of [
    "Restore exact-input staged coreutils snapshot",
    "Verify and restore staged coreutils snapshot",
    "Build remaining coreutils",
  ]) {
    for (const change of [{ if: selected("sed") }, { "continue-on-error": true }]) {
      const changed = steps.map((step) => (step.name === name ? { ...step, ...change } : step))
      expect(stepLoads("programs", changed, index), name).toHaveLength(1)
    }
  }
  for (const condition of [
    undefined,
    `${load.if} && github.ref == 'main' || github.event_name == 'push'`,
    `always() && ${load.if}`,
    `!cancelled() && ${load.if}`,
  ]) {
    const changed = programSteps.concat({ ...load, if: condition })
    expect(stepLoads("programs", changed, index)[0]).toContain("without selecting coreutils")
  }
})
