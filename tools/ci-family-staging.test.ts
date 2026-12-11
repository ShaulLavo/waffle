// A program family's index imports each program's staged receipt (`#prepared/<name>`), so it loads
// only once the whole family is staged. Every CI step that loads an index, directly or through
// another package such as base, runs after the steps that stage the family's last programs, and
// only when its `if:` condition guarantees those steps ran. The scan fails closed: a `bun` or
// `node` invocation it cannot follow to files is an error unless it is listed with a reason.
import { YAML } from "bun"
import { expect, test } from "bun:test"
import { existsSync, globSync, readdirSync, readFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))

/**
 * The step that stages every program of a family and, when that step runs only on a staged-cache
 * miss, the step that restores the staged family on a hit.
 */
interface Staging {
  readonly staged: string
  readonly restored?: string
}

const programsStaging: Readonly<Record<string, Staging>> = {
  awk: { staged: "Build awk", restored: "Verify and restore staged awk snapshot" },
  coreutils: {
    staged: "Build remaining coreutils",
    restored: "Verify and restore staged coreutils snapshot",
  },
  diffutils: {
    staged: "Build diffutils",
    restored: "Verify and restore staged diffutils snapshot",
  },
  findutils: {
    staged: "Build and populate staged findutils snapshot",
    restored: "Verify and restore staged findutils snapshot",
  },
  "git-wasi": { staged: "Build git-wasi", restored: "Verify and restore staged git-wasi snapshot" },
  grep: { staged: "Build and qualify grep and ripgrep" },
  jq: { staged: "Build jq", restored: "Verify and restore staged jq snapshot" },
  ripgrep: { staged: "Build ripgrep", restored: "Verify and restore staged ripgrep snapshot" },
  sed: { staged: "Build sed", restored: "Verify and restore staged sed snapshot" },
  tar: { staged: "Build tar", restored: "Verify and restore staged tar snapshot" },
}

/** Per job, how each family it loads is staged. A job not listed loads no family index. */
const stagingSteps: Readonly<Record<string, Readonly<Record<string, Staging>>>> = {
  programs: programsStaging,
  "browser-webkit": {
    python: {
      staged: "Build CPython test assets on a cache miss",
      restored: "Restore CPython test assets",
    },
  },
}

/**
 * Entries the scan cannot follow, with why each runs no workspace source. A bare name is a package
 * binary, matched as `bun run <name>` or as a path inside node_modules.
 */
const externalEntries: Readonly<Record<string, string>> = {
  $STANDARDS_CLI:
    "the standards CLI is a published package unpacked into the runner's temp directory and runs no workspace source",
  tsc: "TypeScript's compiler checks the files it reads without running them",
}

/** Steps, by job and name, whose invocations the scan cannot follow, with why none loads a family index. */
const unfollowedSteps: Readonly<Record<string, string>> = {
  "core: Report runtime artifact size changes":
    "it measures the runtime package in checkouts of the base and head commits, and the runtime loads no program family",
}

const SCRIPT_FILE = /\.[cm]?[jt]s$/
const TEST_FILE = /[._](test|spec)\.[cm]?[jt]sx?$/
const GLOB = /[*?[]/
const INVOCATION = /\b(?:bun|node)(?=[ \t])/g
const SHELL_OPERATORS = new Set(["|", ";", "&", "(", ")", "<", ">", "\n"])
const WORKSPACE_PATH = /^\$\{?GITHUB_WORKSPACE\}?\//
const INLINE_FLAGS = new Set(["-e", "--eval", "-p", "--print"])
const PRELOAD_FLAGS = new Set(["--preload", "-r", "--require", "--import"])
const VALUE_FLAGS = new Set(["--timeout", "-t", "--test-name-pattern", "--reporter-outfile"])
const MAX_SCRIPT_DEPTH = 8
const INSTALL_SCRIPTS = [
  "preinstall",
  "install",
  "postinstall",
  "preprepare",
  "prepare",
  "postprepare",
]
const PACK_SCRIPTS = ["prepack", "prepare", "postpack"]
const CACHE_MISS = /^steps\.([\w-]+)\.outputs\.cache-hit != 'true'$/
const SELECTED_OUTPUT = /^needs\.artifacts\.outputs\.(\w+) == 'true'$/
const STEP_SUCCEEDED = /^steps\.([\w-]+)\.(?:outcome|conclusion) == 'success'$/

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
function text(value: unknown): string {
  return typeof value === "string" ? value : ""
}

const workflow = record(YAML.parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")))
const jobs = record(workflow.jobs)
const transpiler = new Bun.Transpiler({ loader: "ts" })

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

function importsPrepared(path: string): boolean {
  const imports = transpiler.scanImports(readFileSync(path, "utf8"))
  return imports.some((entry) => entry.path.startsWith("#prepared/"))
}

/** Families whose index imports staged receipts, by the index's path. */
const stagedFamilyIndexes = new Map(
  Array.from(packageDirectories.values()).flatMap((directory): [string, string][] => {
    const index = `${directory}/src/index.ts`
    const path = join(root, index)
    if (!existsSync(path) || !importsPrepared(path)) return []
    return [[index, directory.slice("packages/".length)]]
  }),
)

/** Tracked test files, relative to the root, the way `bun test` discovers them. */
const trackedTestFiles = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root })
  .stdout.toString()
  .split("\0")
  .filter((path) => TEST_FILE.test(path))

/** A shell word with its quotes removed; `expands` when an unquoted or double-quoted `$` is in it. */
interface Word {
  readonly text: string
  readonly expands: boolean
}

/** Appends `char` to a word; `expanding` when a `$` there is a shell expansion. */
function append(word: Word | undefined, char: string, expanding: boolean): Word {
  const expands = (word?.expands ?? false) || (expanding && char === "$")
  return { text: (word?.text ?? "") + char, expands }
}

/** The words of a command line up to its first unquoted shell operator. */
function shellWords(line: string): Word[] {
  const words: Word[] = []
  let word: Word | undefined
  let quote: string | undefined
  for (const char of line) {
    if (quote !== undefined && char === quote) quote = undefined
    else if (quote !== undefined) word = append(word, char, quote === '"')
    else if (char === "'" || char === '"') {
      quote = char
      word = append(word, "", false)
    } else if (SHELL_OPERATORS.has(char)) break
    else if (char !== " " && char !== "\t") word = append(word, char, true)
    else if (word !== undefined) {
      words.push(word)
      word = undefined
    }
  }
  return word === undefined ? words : words.concat(word)
}

/** A path argument relative to the root, or undefined when it depends on a shell value. */
function workspacePath(arg: Word, directory: string): string | undefined {
  if (WORKSPACE_PATH.test(arg.text))
    return workspacePath({ ...arg, text: arg.text.replace(WORKSPACE_PATH, "") }, ".")
  return arg.expands && arg.text.includes("$") ? undefined : join(directory, arg.text)
}

/** What a command line runs: the script files it reaches and the invocations it cannot follow. */
interface Launch {
  readonly files: string[]
  readonly unresolved: string[]
  readonly external: Set<string>
}

function newLaunch(): Launch {
  return { files: [], unresolved: [], external: new Set() }
}

interface Invocation {
  readonly tool: string
  readonly command: string
  readonly directory: string
  readonly depth: number
  readonly launch: Launch
}

interface Arguments {
  readonly directory: string
  readonly operands: readonly Word[]
  readonly flags: ReadonlySet<string>
  readonly preloads: readonly Word[]
  readonly inline: Word | undefined
}

/** Whether `operands` already name the file or script the tool runs, so later words are its own. */
function entryReached(
  tool: string,
  operands: readonly Word[],
  flags: ReadonlySet<string>,
): boolean {
  const first = operands[0]?.text
  if (tool === "node") return operands.length > 0 && !flags.has("--test")
  if (first === "run" || first === "pm") return operands.length > 1
  return operands.length > 0 && first !== "test" && first !== "install"
}

function parseArguments(tool: string, args: readonly Word[], cwd: string): Arguments {
  let directory = cwd
  let inline: Word | undefined
  const operands: Word[] = []
  const flags = new Set<string>()
  const preloads: Word[] = []
  for (let index = 0; index < args.length && !entryReached(tool, operands, flags); index++) {
    const arg = args[index]!.text
    if (arg === "--cwd") directory = join(cwd, args[++index]?.text ?? "")
    else if (arg.startsWith("--cwd=")) directory = join(cwd, arg.slice("--cwd=".length))
    else if (INLINE_FLAGS.has(arg)) inline = args[++index] ?? { text: "", expands: false }
    else if (PRELOAD_FLAGS.has(arg)) preloads.push(args[++index] ?? { text: "", expands: false })
    else if (VALUE_FLAGS.has(arg)) index++
    else if (arg.startsWith("-")) flags.add(arg)
    else operands.push(args[index]!)
  }
  return { directory, operands, flags, preloads, inline }
}

/** Workspace source the inline code of `-e` or `-p` imports or requires. */
function inlineFiles(code: Word, invocation: Invocation): void {
  if (code.expands) return void invocation.launch.unresolved.push(invocation.command)
  const from = join(invocation.directory, "[eval].ts")
  for (const { path } of transpiler.scanImports(code.text)) {
    const target = resolveImport(from, path)
    if (target) invocation.launch.files.push(target)
  }
}

function externalEntry(entry: Word): string | undefined {
  if (Object.hasOwn(externalEntries, entry.text)) return entry.text
  const name = basename(entry.text)
  return entry.text.includes("node_modules/") && Object.hasOwn(externalEntries, name)
    ? name
    : undefined
}

/** The file or package script an entry names. Node runs files only; Bun also runs scripts. */
function entryFiles(entry: Word, invocation: Invocation): void {
  const { directory, launch } = invocation
  const path = workspacePath(entry, directory)
  if (path !== undefined && SCRIPT_FILE.test(path) && existsSync(join(root, path))) {
    launch.files.push(path)
    return
  }
  const scripts = invocation.tool === "bun" ? record(manifest(directory).scripts ?? {}) : {}
  const script = scripts[entry.text]
  const external = externalEntry(entry)
  if (typeof script === "string") launchedFiles(script, directory, launch, invocation.depth + 1)
  else if (external !== undefined) launch.external.add(external)
  else launch.unresolved.push(invocation.command)
}

/** Files a `bun test` path filter selects: a glob the shell expands, an explicit path, or a substring. */
function testFilterMatches(
  filter: Word,
  directory: string,
  candidates: readonly string[],
): string[] {
  const path = workspacePath(filter, directory)
  if (path === undefined) return []
  if (GLOB.test(path)) return globSync(path, { cwd: root }).filter((file) => SCRIPT_FILE.test(file))
  const explicit =
    /^\.{0,2}\//.test(filter.text) && SCRIPT_FILE.test(path) && existsSync(join(root, path))
  return explicit ? [path] : candidates.filter((file) => file.includes(path))
}

/** Test files `bun test` runs: every test file under its directory, or those its filters select. */
function bunTestFiles(filters: readonly Word[], invocation: Invocation): void {
  const { directory, launch } = invocation
  const under = directory === "." ? "" : `${directory}/`
  const candidates = trackedTestFiles.filter((path) => path.startsWith(under))
  if (filters.length === 0) launch.files.push(...candidates)
  for (const filter of filters) {
    const matches = testFilterMatches(filter, directory, candidates)
    if (matches.length === 0) launch.unresolved.push(invocation.command)
    launch.files.push(...matches)
  }
}

/** Files `node --test` runs: each operand is a file or a glob that must match something. */
function nodeTestFiles(patterns: readonly Word[], invocation: Invocation): void {
  const { directory, launch } = invocation
  if (patterns.length === 0) launch.unresolved.push(invocation.command)
  for (const pattern of patterns) {
    const path = workspacePath(pattern, directory)
    const files =
      path === undefined
        ? []
        : globSync(path, { cwd: root }).filter((file) => SCRIPT_FILE.test(file))
    if (files.length === 0) launch.unresolved.push(invocation.command)
    launch.files.push(...files)
  }
}

/**
 * Lifecycle scripts Bun runs around installing or packing: the package's own and, for an install at
 * the root, every workspace's.
 */
function lifecycleFiles(invocation: Invocation, names: readonly string[], workspaces: boolean) {
  const { directory, launch, depth } = invocation
  const directories =
    workspaces && directory === "."
      ? ["."].concat(Array.from(packageDirectories.values()))
      : [directory]
  for (const packageDirectory of directories) {
    const scripts = record(manifest(packageDirectory).scripts ?? {})
    for (const name of names) {
      const script = scripts[name]
      if (typeof script === "string") launchedFiles(script, packageDirectory, launch, depth + 1)
    }
  }
}

/** Files the operands of an invocation run: tests, lifecycle scripts, or one entry. */
function operandFiles(args: Arguments, invocation: Invocation): void {
  const { tool, launch } = invocation
  const [first, ...rest] = args.operands
  if (tool === "node" && args.flags.has("--test")) return nodeTestFiles(args.operands, invocation)
  if (first === undefined) return
  if (tool === "node") return entryFiles(first, invocation)
  if (first.text === "test") return bunTestFiles(rest, invocation)
  if (first.text === "install") return lifecycleFiles(invocation, INSTALL_SCRIPTS, true)
  if (first.text === "pm" && rest[0]?.text === "pack") {
    return lifecycleFiles(invocation, PACK_SCRIPTS, false)
  }
  const entry = first.text === "run" ? rest[0] : first
  if (entry === undefined) launch.unresolved.push(invocation.command)
  else entryFiles(entry, invocation)
}

/** Files one `bun` or `node` invocation runs; `line` is the command line from the tool on. */
function invocationFiles(line: string, cwd: string, depth: number, launch: Launch): void {
  const [tool, ...words] = shellWords(line)
  const args = parseArguments(tool!.text, words, cwd)
  const command = [tool!.text].concat(words.map((word) => word.text)).join(" ")
  const invocation = { tool: tool!.text, command, directory: args.directory, depth, launch }
  for (const preload of args.preloads) entryFiles(preload, invocation)
  if (args.inline !== undefined) return inlineFiles(args.inline, invocation)
  operandFiles(args, invocation)
}

/** Script files a shell command line runs through `bun` or `node` from `cwd`. */
function launchedFiles(script: string, cwd: string, launch = newLaunch(), depth = 0): Launch {
  if (depth > MAX_SCRIPT_DEPTH) throw new Error(`Package scripts nest too deeply: ${script}`)
  const commands = script.replaceAll(/\\\n/g, " ")
  for (const match of commands.matchAll(INVOCATION)) {
    invocationFiles(commands.slice(match.index), cwd, depth, launch)
  }
  return launch
}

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

/** The `&&` clauses of an `if:` condition; a clause with a top-level `||` stays whole. */
function clauses(condition: unknown): string[] {
  const source = text(condition)
    .replace(/^\$\{\{([\s\S]*)\}\}$/, "$1")
    .replaceAll(/\s+/g, " ")
    .trim()
  if (source === "") return []
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let index = 0; index < source.length; index++) {
    if (source[index] === "(") depth++
    else if (source[index] === ")") depth--
    else if (depth === 0 && source.startsWith("&&", index)) {
      parts.push(source.slice(start, index).trim())
      start = index + 2
    }
  }
  return parts.concat(source.slice(start).trim())
}

/**
 * Per selected output, the outputs it implies: the artifacts job's select step computes an output
 * as `any` over others, so each of those implies it.
 */
function selectionImplications(): Map<string, Set<string>> {
  const artifacts = record(jobs.artifacts)
  const select = list(artifacts.steps).find((step) => step.id === "select")
  if (select === undefined) throw new Error("The artifacts job has no select step")
  const variables = new Map<string, string>()
  for (const [output, value] of Object.entries(record(artifacts.outputs))) {
    const variable = /^\$\{\{ steps\.select\.outputs\.(\w+) \}\}$/.exec(text(value))?.[1]
    if (variable !== undefined) variables.set(variable, output)
  }
  const direct = new Map<string, string[]>()
  for (const [, target, sources] of text(select.run).matchAll(
    /^ *(\w+)=\$\(any((?: "\$\w+")+)\)$/gm,
  )) {
    for (const [, source] of sources!.matchAll(/"\$(\w+)"/g)) {
      direct.set(source!, (direct.get(source!) ?? []).concat(target!))
    }
  }
  return new Map(
    Array.from(variables, ([variable, output]): [string, Set<string>] => {
      const implied = new Set<string>()
      const seen = new Set<string>()
      const pending = [variable]
      for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
        if (seen.has(next)) continue
        seen.add(next)
        const name = variables.get(next)
        if (name !== undefined) implied.add(name)
        pending.push(...(direct.get(next) ?? []))
      }
      return [output, implied]
    }),
  )
}

const implications = selectionImplications()

/** Every clause known to hold while a step runs: its own and its job's, expanded by implication. */
function facts(
  job: Record<string, unknown>,
  steps: readonly Record<string, unknown>[],
  index: number,
) {
  const known = new Set<string>()
  const pending = clauses(job.if).concat(clauses(steps[index]!.if))
  for (let clause = pending.pop(); clause !== undefined; clause = pending.pop()) {
    if (known.has(clause)) continue
    known.add(clause)
    const output = SELECTED_OUTPUT.exec(clause)?.[1]
    for (const implied of implications.get(output ?? "") ?? []) {
      pending.push(`needs.artifacts.outputs.${implied} == 'true'`)
    }
    const succeeded = STEP_SUCCEEDED.exec(clause)?.[1]
    const before = steps.slice(0, index).find((step) => step.id === succeeded)
    if (before) pending.push(...clauses(before.if))
  }
  return known
}

/** Clauses that together guarantee the family is staged, or why the staging steps cannot. */
function stagingConditions(
  steps: readonly Record<string, unknown>[],
  staging: Staging,
): string[] | string {
  const staged = steps.find((step) => step.name === staging.staged)!
  const builds = clauses(staged.if)
  const cache = builds.map((clause) => CACHE_MISS.exec(clause)?.[1]).find(Boolean)
  if (cache === undefined)
    return staging.restored === undefined
      ? builds
      : `but "${staging.staged}" does not run on a cache miss only`
  const restored = steps.find((step) => step.name === staging.restored)
  if (restored === undefined)
    return `but nothing restores a hit when "${staging.staged}" is skipped`
  const hit = `steps.${cache}.outputs.cache-hit == 'true'`
  const restores = clauses(restored.if)
  if (restored.id !== cache && !restores.includes(hit))
    return `but "${staging.restored}" does not run on a ${cache} hit`
  return builds
    .concat(restores)
    .filter((clause) => clause !== hit && CACHE_MISS.exec(clause)?.[1] !== cache)
}

function stepIndex(steps: readonly Record<string, unknown>[], name: string | undefined): number {
  return name === undefined ? -1 : steps.findIndex((step) => step.name === name)
}

/** Why the step at `index` may load a family before `staging` stages it, if it may. */
function familyProblem(
  job: Record<string, unknown>,
  steps: readonly Record<string, unknown>[],
  index: number,
  staging: Staging | undefined,
) {
  if (staging === undefined) return "before it is staged"
  const stagedAt = stepIndex(steps, staging.staged)
  if (stagedAt < 0 || index < stagedAt) return "before it is staged"
  if (index <= stepIndex(steps, staging.restored)) return "before a cache hit restores it"
  const required = stagingConditions(steps, staging)
  if (typeof required === "string") return required
  const known = facts(job, steps, index)
  const missing = Array.from(new Set(required)).filter((clause) => !known.has(clause))
  return missing.length === 0 ? "" : `when its staging steps may not run (${missing.join(" && ")})`
}

/**
 * Each place a job loads a family index it may not have staged, or runs a command the scan cannot
 * follow. `used` collects the allowlist entries the job relies on.
 */
function jobProblems(
  jobName: string,
  job: Record<string, unknown>,
  used = new Set<string>(),
): string[] {
  const steps = list(job.steps)
  const staging = stagingSteps[jobName] ?? {}
  return steps.flatMap((step, index) => {
    if (typeof step.run !== "string") return []
    const launch = launchedFiles(step.run, text(step["working-directory"]) || ".")
    for (const entry of launch.external) used.add(entry)
    const stepKey = `${jobName}: ${text(step.name)}`
    const excused = Object.hasOwn(unfollowedSteps, stepKey) && launch.unresolved.length > 0
    if (excused) used.add(stepKey)
    const unresolved = (excused ? [] : launch.unresolved).map(
      (command) =>
        `${jobName}: "${text(step.name)}" runs \`${command}\`, which the scan cannot follow`,
    )
    const loads = Array.from(familiesLoaded(launch.files), (family) => {
      const problem = familyProblem(job, steps, index, staging[family])
      return problem && `${jobName}: "${text(step.name)}" loads the ${family} index ${problem}`
    })
    return unresolved.concat(loads.filter(Boolean))
  })
}

function loads(script: string): string[] {
  const launch = launchedFiles(script, ".")
  expect(launch.unresolved).toEqual([])
  return Array.from(familiesLoaded(launch.files)).toSorted()
}

test("the step scan follows package scripts, test filters and package imports to the family indexes", () => {
  expect(loads("bun run --cwd packages/coreutils test:echo:wasi")).toEqual(["coreutils"])
  expect(loads("bun test packages/coreutils/tests/echo")).toEqual(["coreutils"])
  expect(loads("bun test tools/family-metadata.test.ts")).toEqual(
    ["coreutils", "findutils", "grep", "ripgrep", "sed"].toSorted(),
  )
  expect(loads("node --test tools/program-family-manifest.test.ts").length).toBe(5)
  expect(loads('node "$GITHUB_WORKSPACE/tools/program-family-manifest.test.ts"').length).toBe(5)
  expect(loads("bun -e 'import \"@waffle-os/coreutils\"'")).toEqual(["coreutils"])
  expect(loads("bun run programs:gh")).toEqual([])
  const staged = Object.values(stagingSteps).flatMap((families) => Object.keys(families))
  expect(staged.toSorted()).toEqual(Array.from(stagedFamilyIndexes.values()).toSorted())
})

test("an invocation the scan cannot follow fails it", () => {
  for (const command of [
    "bun run no-such-script",
    "bun test no-such-test-filter",
    'node "$SOME_TOOL/cli.js"',
    "node --test no-such-file.test.ts",
    "node tools/no-such-tool.ts",
    'bun -e "$CODE"',
  ]) {
    expect(launchedFiles(command, ".").unresolved, command).toHaveLength(1)
  }
})

test("a step that may load a family before it is staged fails the check", () => {
  const programs = record(jobs.programs)
  const steps = list(programs.steps)
  const early: Record<string, unknown> = {
    name: "Run echo early",
    run: "bun test packages/coreutils/tests/echo",
  }
  expect(jobProblems("programs", { ...programs, steps: [early].concat(steps) })).toEqual([
    'programs: "Run echo early" loads the coreutils index before it is staged',
  ])
  const late = {
    name: "Run echo when only sed is selected",
    if: "needs.artifacts.outputs.sed == 'true'",
    run: "bun test packages/coreutils/tests/echo",
  }
  expect(jobProblems("programs", { ...programs, steps: steps.concat(late) })).toEqual([
    `programs: "${late.name}" loads the coreutils index when its staging steps may not run (needs.artifacts.outputs.coreutils == 'true')`,
  ])
  const restore = "Verify and restore staged coreutils snapshot"
  const unrestored = steps.map((step) =>
    step.name === restore ? { ...step, if: "needs.artifacts.outputs.coreutils == 'true'" } : step,
  )
  expect(jobProblems("programs", { ...programs, steps: unrestored })).toContain(
    `programs: "Pack and qualify coreutils" loads the coreutils index but "${restore}" does not run on a coreutils-staged hit`,
  )
})

test("every CI step that loads a family index runs after the family is staged, whenever it runs", () => {
  for (const [job, families] of Object.entries(stagingSteps)) {
    const names = list(record(jobs[job]).steps).map((step) => text(step.name))
    for (const staging of Object.values(families)) {
      expect(names, `${job}: ${staging.staged}`).toContain(staging.staged)
      if (staging.restored !== undefined)
        expect(names, `${job}: ${staging.restored}`).toContain(staging.restored)
    }
  }
  const used = new Set<string>()
  expect(
    Object.entries(jobs).flatMap(([name, job]) => jobProblems(name, record(job), used)),
  ).toEqual([])
  const allowed = Object.keys(externalEntries).concat(Object.keys(unfollowedSteps))
  expect(Array.from(used).toSorted()).toEqual(allowed.toSorted())
})
