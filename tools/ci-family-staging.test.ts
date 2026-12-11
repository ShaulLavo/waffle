// A program family's index imports each program's staged receipt (`#prepared/<name>`), so it loads
// only once the whole family is staged. Every CI step that loads an index, directly or through
// another package such as base, runs after the step that stages the family's last programs.
import { YAML } from "bun"
import { expect, test } from "bun:test"
import { existsSync, globSync, readdirSync, readFileSync } from "node:fs"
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

const SCRIPT_FILE = /\.[cm]?[jt]s$/
const INVOCATION = /\b(bun|node)((?:[ \t]+[^\s|;&()]+)+)/g
const MAX_SCRIPT_DEPTH = 8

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
  return existsSync(path) ? record(JSON.parse(readFileSync(path, "utf8"))) : {}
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
    if (!existsSync(path) || !readFileSync(path, "utf8").includes('from "#prepared/')) return []
    return [[index, directory.slice("packages/".length)]]
  }),
)

/** Files `bun` or `node` runs for one invocation's arguments, package scripts expanded. */
function invocationFiles(tool: string, args: readonly string[], cwd: string, depth: number) {
  let directory = cwd
  let testMode = false
  const operands: string[] = []
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === "--cwd") directory = join(cwd, args[++index] ?? "")
    else if (arg.startsWith("--cwd=")) directory = join(cwd, arg.slice("--cwd=".length))
    else if (arg === "--test" && tool === "node") testMode = true
    else if (!arg.startsWith("-")) operands.push(arg)
  }
  if (tool === "bun" && operands[0] === "test") return testFiles(operands.slice(1), directory)
  if (testMode) return testFiles(operands, directory)
  const entry = tool === "bun" && operands[0] === "run" ? operands[1] : operands[0]
  if (entry === undefined) return []
  if (SCRIPT_FILE.test(entry)) return testFiles([entry], directory)
  const script = record(manifest(directory).scripts ?? {})[entry]
  return typeof script === "string" ? launchedFiles(script, directory, depth + 1) : []
}

function testFiles(patterns: readonly string[], directory: string): string[] {
  return patterns.flatMap((pattern) =>
    globSync(pattern, { cwd: join(root, directory) })
      .filter((path) => SCRIPT_FILE.test(path))
      .map((path) => relative(root, join(root, directory, path))),
  )
}

/** Script files a shell command line runs through `bun` or `node` from `cwd`. */
function launchedFiles(script: string, cwd: string, depth = 0): string[] {
  if (depth > MAX_SCRIPT_DEPTH) throw new Error(`Package scripts nest too deeply: ${script}`)
  const commands = script.replaceAll(/\\\n/g, " ")
  return Array.from(commands.matchAll(INVOCATION), (match) =>
    invocationFiles(match[1]!, match[2]!.trim().split(/[ \t]+/), cwd, depth),
  ).flat()
}

const transpiler = new Bun.Transpiler({ loader: "ts" })

/** The file an import resolves to, relative to the root, when it is workspace source. */
function resolveImport(from: string, specifier: string): string | undefined {
  if (specifier.startsWith(".")) {
    const base = join(dirname(from), specifier)
    const candidates = [base, base.replace(/\.js$/, ".ts"), `${base}.ts`, `${base}/index.ts`]
    return candidates.find((path) => SCRIPT_FILE.test(path) && existsSync(join(root, path)))
  }
  const directory = packageDirectories.get(specifier)
  const index = directory && `${directory}/src/index.ts`
  return index && existsSync(join(root, index)) ? index : undefined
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

/** Each place a job loads a family index before that family's last staging step. */
function unstagedLoads(jobName: string, steps = list(record(jobs[jobName]).steps)): string[] {
  const names = steps.map((step) => String(step.name ?? ""))
  const staging = stagingSteps[jobName] ?? {}
  return steps.flatMap((step, index) => {
    if (typeof step.run !== "string") return []
    const cwd = String(step["working-directory"] ?? ".")
    return Array.from(familiesLoaded(launchedFiles(step.run, cwd)), (family) => {
      const stagedAt = family in staging ? names.indexOf(staging[family]!) : -1
      if (stagedAt >= 0 && index >= stagedAt) return ""
      return `${jobName}: "${names[index]}" loads the ${family} index before it is staged`
    }).filter(Boolean)
  })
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

test("every CI step that loads a family index runs after the family is staged", () => {
  for (const [job, families] of Object.entries(stagingSteps)) {
    const names = list(record(jobs[job]).steps).map((step) => String(step.name ?? ""))
    for (const step of Object.values(families)) expect(names, `${job}: ${step}`).toContain(step)
  }
  expect(Object.keys(jobs).flatMap((job) => unstagedLoads(job))).toEqual([])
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
