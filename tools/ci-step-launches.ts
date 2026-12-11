// What CI steps run. Each `run:` script, including the steps of local composite actions, is parsed
// as shell, and every `bun` or `node` command is resolved to the workspace files it executes. A form
// the resolver does not model is reported as unresolved, never guessed.
//
// Outside a static scan, by design: programs that start bun or node themselves (cargo build
// scripts, Python, a script's own child processes), bundled output, imports computed at run time,
// modules git does not track, and remote actions, which run their own code.
import { Glob, YAML } from "bun"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { basename, dirname, join, normalize } from "node:path"
import {
  parse,
  type CallExpr,
  type FuncDecl,
  type Word as ShellWord,
  type WordPart,
} from "sh-syntax"

/** Commands the resolver follows, and the subcommands of Bun it models. */
export const Tool = { bun: "bun", node: "node" } as const
export type Tool = (typeof Tool)[keyof typeof Tool]
const BunCommand = { run: "run", test: "test", install: "install", pm: "pm", pack: "pack" } as const

/** Commands that run a package other than through bun or node, which the resolver does not model. */
const PACKAGE_RUNNERS = new Set([
  "npm",
  "npx",
  "pnpm",
  "pnpx",
  "yarn",
  "bunx",
  "corepack",
  "deno",
  "tsx",
  "ts-node",
])
/** Package runners whose first operand names the package they run. */
const PACKAGE_EXECUTORS = new Set(["npx", "pnpx", "bunx"])
const RUNNERS = new Set<string>(Array.from(PACKAGE_RUNNERS).concat(Tool.bun, Tool.node))
const SHELLS = new Set(["sh", "bash"])
const SOURCE_COMMANDS = new Set([".", "source"])
const DIRECTORY_COMMANDS = new Set(["cd", "pushd", "popd"])
const OPTIONS_VARIABLES = /\b(?:NODE|BUN)_OPTIONS\b/

/** Commands that run the command after their own options, with the options that take a value. */
const WRAPPERS: Readonly<
  Record<string, { readonly values: readonly string[]; readonly operands: number }>
> = {
  env: { values: ["-u", "--unset"], operands: 0 },
  timeout: { values: ["-s", "--signal", "-k", "--kill-after"], operands: 1 },
  exec: { values: ["-a"], operands: 0 },
  nice: { values: ["-n", "--adjustment"], operands: 0 },
  nohup: { values: [], operands: 0 },
  time: { values: [], operands: 0 },
  setsid: { values: [], operands: 0 },
}
/** Wrapper options that change what or where the wrapped command runs. */
const WRAPPER_REFUSED = new Set(["-C", "--chdir", "-S", "--split-string"])

/** Tool flags the resolver acts on, beyond classifying them. */
const Flag = {
  cwd: "--cwd",
  test: "--test",
  version: "--version",
  ignoreScripts: "--ignore-scripts",
} as const

/** Shell builtins with their own handling. */
const Builtin = { command: "command", eval: "eval" } as const
const SHELL_SCRIPT_FLAG = "-c"
const LOOKUP_FLAGS = new Set(["-v", "-V"])

const FlagKind = {
  value: "value",
  none: "none",
  inline: "inline",
  preload: "preload",
  filter: "filter",
} as const
type FlagKind = (typeof FlagKind)[keyof typeof FlagKind]

/** The flags each tool accepts before its entry, by what they do. Any other flag is unresolved. */
const FLAGS: Readonly<Record<Tool, Readonly<Record<string, FlagKind>>>> = {
  bun: {
    [Flag.version]: FlagKind.none,
    [Flag.cwd]: FlagKind.value,
    "--no-install": FlagKind.none,
    "--silent": FlagKind.none,
    "--frozen-lockfile": FlagKind.none,
    [Flag.ignoreScripts]: FlagKind.none,
    "--timeout": FlagKind.value,
    "-t": FlagKind.value,
    "--test-name-pattern": FlagKind.value,
    "--reporter": FlagKind.value,
    "--reporter-outfile": FlagKind.value,
    "--parallel": FlagKind.value,
    "--destination": FlagKind.value,
    "--filename": FlagKind.value,
    "-e": FlagKind.inline,
    "--eval": FlagKind.inline,
    "-p": FlagKind.inline,
    "--print": FlagKind.inline,
    "--preload": FlagKind.preload,
    "-r": FlagKind.preload,
    "--require": FlagKind.preload,
    "--import": FlagKind.preload,
    "--filter": FlagKind.filter,
    "-F": FlagKind.filter,
  },
  node: {
    [Flag.version]: FlagKind.none,
    [Flag.test]: FlagKind.none,
    "--disable-warning": FlagKind.value,
    "-e": FlagKind.inline,
    "--eval": FlagKind.inline,
    "-p": FlagKind.inline,
    "--print": FlagKind.inline,
    "--import": FlagKind.preload,
    "-r": FlagKind.preload,
    "--require": FlagKind.preload,
    "--loader": FlagKind.preload,
    "--experimental-loader": FlagKind.preload,
  },
}
/** Flags whose value must be the next word; an attached `=value` there is unresolved. */
const SEPARATE_VALUE_KINDS = new Set<FlagKind>([FlagKind.inline, FlagKind.preload])

const SCRIPT_FILE = /\.[cm]?[jt]s$/
const SHELL_FILE = /\.(?:sh|bash)$/
const TEST_FILE = /[._](test|spec)\.[cm]?[jt]sx?$/
const WORKSPACE_PATH = /^\$\{?GITHUB_WORKSPACE\}?(?:\/|$)/
/** A command name that runs the arguments of the enclosing script or function. */
const POSITIONAL = /^\$(?:@|\*|\d)$/
const EXPRESSION = /\$\{\{([^}]*)\}\}/g
const MAX_DEPTH = 8
const INSTALL_SCRIPTS = [
  "preinstall",
  "install",
  "postinstall",
  "preprepare",
  "prepare",
  "postprepare",
]
const PACK_SCRIPTS = ["prepack", "prepare", "postpack"]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
export function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error("Expected mapping")
  return value
}
export function text(value: unknown): string {
  return typeof value === "string" ? value : ""
}

/** The tracked workspace the resolver reads. Probes overlay fixture files on the repository. */
export interface Workspace {
  readonly files: ReadonlySet<string>
  read(path: string): string
}

/** The repository at `root`, as git tracks it. */
export function repositoryWorkspace(root: string): Workspace {
  let listing: string
  try {
    listing = execFileSync("git", ["ls-files", "-z"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
  } catch (error) {
    throw new Error(`git ls-files failed in ${root}; the scan reads tracked files only`, {
      cause: error,
    })
  }
  const files = new Set(listing.split("\0").filter(Boolean))
  if (files.size === 0) throw new Error(`git ls-files listed no files in ${root}`)
  return { files, read: (path) => readFileSync(join(root, path), "utf8") }
}

/** `base` with `fixtures` (path to content) added or replacing its files. */
export function overlayWorkspace(
  base: Workspace,
  fixtures: Readonly<Record<string, string>>,
): Workspace {
  const files = new Set(base.files)
  for (const path of Object.keys(fixtures)) files.add(path)
  return { files, read: (path) => fixtures[path] ?? base.read(path) }
}

export function manifest(workspace: Workspace, directory: string): Record<string, unknown> {
  const path = join(directory, "package.json")
  return workspace.files.has(path) ? record(JSON.parse(workspace.read(path))) : {}
}

const directoryCache = new WeakMap<Workspace, Map<string, string>>()

/** Workspace package directories by package name. */
export function packageDirectories(workspace: Workspace): Map<string, string> {
  const cached = directoryCache.get(workspace)
  if (cached !== undefined) return cached
  const directories = new Map<string, string>()
  for (const path of workspace.files) {
    if (!/^packages\/[^/]+\/package\.json$/.test(path)) continue
    const name = manifest(workspace, dirname(path)).name
    if (typeof name === "string") directories.set(name, dirname(path))
  }
  directoryCache.set(workspace, directories)
  return directories
}

/** The tracked file an import resolves to, when it is workspace source. */
export function resolveImport(
  workspace: Workspace,
  from: string,
  specifier: string,
): string | undefined {
  if (specifier.startsWith(".")) {
    const base = join(dirname(from), specifier)
    const candidates = [base, base.replace(/\.js$/, ".ts"), `${base}.ts`, `${base}/index.ts`]
    return candidates.find((path) => SCRIPT_FILE.test(path) && workspace.files.has(path))
  }
  const directory = packageDirectories(workspace).get(specifier)
  const index = directory && `${directory}/src/index.ts`
  return index && workspace.files.has(index) ? index : undefined
}

/** A command the resolver cannot follow; `entry` names an entry that is neither a file nor a script. */
export interface Unresolved {
  readonly command: string
  readonly reason: string
  readonly entry?: string
}

/** What a script runs: the files it reaches and the commands it cannot follow. */
export interface Launch {
  readonly files: string[]
  readonly unresolved: Unresolved[]
}

/** A shell word with quotes removed: `expands` for a `$` expansion, `glob` for unquoted pathname patterns. */
interface Word {
  readonly text: string
  readonly expands: boolean
  readonly glob: boolean
}

function paramText(part: Extract<WordPart, { type: "ParamExp" }>): string {
  if (part.param === null) return "${…}"
  const simple =
    !part.excl &&
    !part.length &&
    !part.width &&
    part.index === null &&
    part.slice === null &&
    part.repl === null &&
    part.exp === null &&
    part.nestedParam === null &&
    part.modifiers.length === 0
  return simple ? `$${part.param.value}` : "${…}"
}

function partWord(part: WordPart, quoted: boolean): Word {
  if (part.type === "Lit")
    return { text: part.value, expands: false, glob: !quoted && /[*?[]/.test(part.value) }
  if (part.type === "SglQuoted") return { text: part.value, expands: false, glob: false }
  if (part.type === "DblQuoted") return joinParts(part.parts, true)
  if (part.type === "ParamExp") return { text: paramText(part), expands: true, glob: false }
  return { text: "$(…)", expands: true, glob: false }
}

function joinParts(parts: readonly WordPart[], quoted: boolean): Word {
  const words = parts.map((part) => partWord(part, quoted))
  return {
    text: words.map((word) => word.text).join(""),
    expands: words.some((word) => word.expands),
    glob: words.some((word) => word.glob),
  }
}

function shellWord(word: ShellWord): Word {
  return joinParts(word.parts, false)
}

/** A path argument relative to the root, or undefined when it depends on a shell value or leaves the root. */
function workspacePath(word: Word, directory: string): string | undefined {
  const absolute = WORKSPACE_PATH.test(word.text)
  const rest = absolute ? word.text.replace(WORKSPACE_PATH, "") : word.text
  if ((word.expands && rest.includes("$")) || (!absolute && rest.startsWith("/"))) return undefined
  const path = normalize(join(absolute ? "." : directory, rest)).replace(/\/$/, "")
  return path === ".." || path.startsWith("../") || path.startsWith("/") ? undefined : path
}

/** Where a script runs and what it may run: `cwd` is undefined after an unmodelled `cd`. */
interface Scope {
  readonly workspace: Workspace
  readonly launch: Launch
  readonly depth: number
  /** Why every bun or node command here is unresolved, such as NODE_OPTIONS in the environment. */
  readonly tainted: string | undefined
  /** Inside a script file or function, whose callers' arguments were checked for runners. */
  readonly positional: boolean
  cwd: string | undefined
}

function unresolved(scope: Scope, command: string, reason: string, entry?: string): void {
  scope.launch.unresolved.push(
    entry === undefined ? { command, reason } : { command, reason, entry },
  )
}

/** Replaces GitHub expressions, which the runner substitutes before the shell parses the script. */
function substituteExpressions(script: string): string {
  return script.replaceAll(EXPRESSION, (_, expression: string) =>
    expression.trim() === "github.workspace" ? "$GITHUB_WORKSPACE" : "$GITHUB_EXPRESSION",
  )
}

/** Files a shell script runs through bun or node, starting in `cwd`. */
export async function scriptLaunch(
  workspace: Workspace,
  script: string,
  cwd: string,
  tainted?: string,
): Promise<Launch> {
  const launch: Launch = { files: [], unresolved: [] }
  await scanScript(script, { workspace, launch, depth: 0, tainted, positional: false, cwd })
  return launch
}

async function scanScript(script: string, scope: Scope): Promise<void> {
  if (scope.depth > MAX_DEPTH) throw new Error(`Scripts nest too deeply: ${script}`)
  let file
  try {
    file = await parse(substituteExpressions(script))
  } catch {
    return unresolved(scope, script.split("\n")[0]!, "the script does not parse as shell")
  }
  await visit(file.stmts, scope)
}

function isCall(node: unknown): node is CallExpr {
  return isRecord(node) && node.type === "CallExpr"
}
function isFunction(node: unknown): node is FuncDecl {
  return isRecord(node) && node.type === "FuncDecl"
}

/**
 * Visits shell syntax in source order. Subshells and substitutions get their own working directory,
 * and a function body runs wherever it is later called, so its directory is unknown.
 */
async function visit(node: unknown, scope: Scope): Promise<void> {
  if (Array.isArray(node)) {
    for (const child of node) await visit(child, scope)
    return
  }
  if (isCall(node)) return visitCall(node, scope)
  if (isFunction(node)) return visit(node.body, { ...scope, positional: true, cwd: undefined })
  if (!isRecord(node)) return
  const own = node.type === "Subshell" || node.type === "CmdSubst" || node.type === "ProcSubst"
  await visitChildren(node, own ? { ...scope } : scope)
}

async function visitChildren(node: Record<string, unknown>, scope: Scope): Promise<void> {
  for (const [key, child] of Object.entries(node)) {
    if (key !== "type") await visit(child, scope)
  }
}

async function visitCall(call: CallExpr, scope: Scope): Promise<void> {
  for (const assign of call.assigns) await visit(assign.value, scope)
  for (const word of call.args) await visit(word, scope)
  const assigned = call.assigns.map((assign) => assign.name?.value ?? "")
  const words = call.args.map(shellWord)
  const command = words.map((word) => word.text).join(" ")
  if (assigned.some((name) => OPTIONS_VARIABLES.test(name)) && words.length > 0) {
    return commandWords(words, command, {
      ...scope,
      tainted: "it sets NODE_OPTIONS or BUN_OPTIONS",
    })
  }
  if (words.length > 0) await commandWords(words, command, scope)
}

/** Why a wrapper's option or assignment is not modelled, if it is not. */
function wrapperRefusal(wrapper: string, word: string): string | undefined {
  if (WRAPPER_REFUSED.has(word.split("=")[0]!))
    return `the wrapper option ${wrapper} ${word} is not modelled`
  if (wrapper === "env" && /^\w+=/.test(word) && OPTIONS_VARIABLES.test(word)) {
    return "it sets NODE_OPTIONS or BUN_OPTIONS"
  }
  return undefined
}

/** The index of the command one wrapper at `start` runs, or why the wrapper is refused. */
function skipWrapper(words: readonly Word[], start: number): number | string {
  const name = basename(words[start]!.text)
  const wrapper = WRAPPERS[name]!
  let operands = wrapper.operands
  for (let index = start + 1; index < words.length; index++) {
    const word = words[index]!.text
    const refusal = wrapperRefusal(name, word)
    if (refusal !== undefined) return refusal
    if (name === "env" && /^\w+=/.test(word)) continue
    if (wrapper.values.includes(word)) index++
    else if (!word.startsWith("-") && operands-- <= 0) return index
  }
  return words.length
}

/** The command after any wrappers such as `env` or `timeout`, or why it cannot be found. */
function unwrap(words: readonly Word[]): {
  readonly words: readonly Word[]
  readonly refused?: string
} {
  let index = 0
  while (Object.hasOwn(WRAPPERS, basename(words[index]?.text ?? ""))) {
    const next = skipWrapper(words, index)
    if (typeof next === "string") return { words, refused: next }
    index = next
  }
  return { words: words.slice(index) }
}

async function commandWords(all: readonly Word[], command: string, scope: Scope): Promise<void> {
  const { words, refused } = unwrap(all)
  if (refused !== undefined) return unresolved(scope, command, refused)
  const name = words[0]
  if (name === undefined) return
  if (scope.positional && POSITIONAL.test(name.text)) return
  if (name.expands || (name.glob && name.text !== "[")) {
    return unresolved(scope, command, "the command name is a shell expansion or pattern", name.text)
  }
  const program = basename(name.text)
  if (program === Builtin.command && LOOKUP_FLAGS.has(words[1]?.text ?? "")) return
  if (DIRECTORY_COMMANDS.has(program)) return changeDirectory(program, words, scope)
  if (SHELLS.has(program)) return shellCommand(words, command, scope)
  if (SOURCE_COMMANDS.has(program) || program === Builtin.eval)
    return sourceCommand(words, command, scope)
  if (name.text.includes("/")) return scriptFile(words, command, scope)
  if (PACKAGE_RUNNERS.has(program)) return packageRunner(program, words, command, scope)
  if (program === Tool.bun || program === Tool.node)
    return toolCommand(program, words.slice(1), command, scope)
  unresolvedIfRunner(words, command, scope)
}

/** A package runner; an executor's entry names the package it runs, as `bunx playwright`. */
function packageRunner(
  program: string,
  words: readonly Word[],
  command: string,
  scope: Scope,
): void {
  const operand = words.slice(1).find((word) => !word.text.startsWith("-"))
  const entry =
    PACKAGE_EXECUTORS.has(program) && operand !== undefined
      ? `${program} ${operand.text}`
      : undefined
  unresolved(scope, command, `${program} runs packages the scan does not model`, entry)
}

/** A command that is not a runner itself but names one, as `xargs bun` or `find -exec node` do. */
function unresolvedIfRunner(words: readonly Word[], command: string, scope: Scope): void {
  const runner = words.slice(1).find((word) => RUNNERS.has(basename(word.text)))
  if (runner) unresolved(scope, command, `it passes ${runner.text} to another command`)
}

function changeDirectory(program: string, words: readonly Word[], scope: Scope): void {
  const target = words[1]
  const absolute = program !== "popd" && target !== undefined && WORKSPACE_PATH.test(target.text)
  scope.cwd = absolute ? workspacePath(target, ".") : undefined
}

async function shellCommand(words: readonly Word[], command: string, scope: Scope): Promise<void> {
  const flag = words.findIndex((word) => word.text === SHELL_SCRIPT_FLAG)
  const script = flag < 0 ? words[1] : words[flag + 1]
  if (script === undefined)
    return unresolved(scope, command, "the shell reads its script from stdin")
  if (flag >= 0 && !script.expands)
    return scanScript(script.text, { ...scope, depth: scope.depth + 1 })
  if (flag >= 0) return unresolved(scope, command, "the shell script is a shell expansion")
  return scriptFile(words.slice(words.indexOf(script)), command, scope)
}

async function sourceCommand(words: readonly Word[], command: string, scope: Scope): Promise<void> {
  if (basename(words[0]!.text) === Builtin.eval)
    return unresolved(scope, command, "eval runs computed code")
  const file = words[1]
  if (file === undefined) return unresolved(scope, command, "nothing is sourced")
  return scriptFile(words.slice(1), command, scope)
}

/**
 * The file `words[0]` names, run with the rest as arguments. A tracked shell script is scanned in
 * the current directory, and its arguments are checked for runners since `"$@"` may run them.
 */
async function scriptFile(words: readonly Word[], command: string, scope: Scope): Promise<void> {
  const file = words[0]!
  const path = scope.cwd === undefined ? undefined : workspacePath(file, scope.cwd)
  const dependency = path === undefined ? undefined : dependencyName(path)
  if (dependency !== undefined)
    return unresolved(scope, command, "it runs a dependency", dependency)
  if (path === undefined || !SHELL_FILE.test(path) || !scope.workspace.files.has(path)) {
    return unresolved(
      scope,
      command,
      "it runs a file that is not a tracked shell script",
      file.text,
    )
  }
  unresolvedIfRunner(words, command, scope)
  await scanScript(scope.workspace.read(path), {
    ...scope,
    positional: true,
    depth: scope.depth + 1,
  })
}

/** The package a `node_modules` path belongs to, or its bin name under `.bin`. */
function dependencyName(path: string): string | undefined {
  const segments = path.split("/")
  const at = segments.lastIndexOf("node_modules")
  if (at < 0) return undefined
  const [first, second] = segments.slice(at + 1)
  if (first === ".bin" || !first?.startsWith("@")) return first === ".bin" ? second : first
  return `${first}/${second}`
}

interface Arguments {
  directory: string
  inline: Word | undefined
  refused: string | undefined
  readonly operands: Word[]
  readonly flags: Set<string>
  readonly preloads: Word[]
}

/** Whether `operands` already name what the tool runs, so later words belong to it. */
function entryReached(tool: Tool, operands: readonly Word[], flags: ReadonlySet<string>): boolean {
  const first = operands[0]?.text
  if (tool === Tool.node) return operands.length > 0 && !flags.has(Flag.test)
  if (first === BunCommand.run || first === BunCommand.pm) return operands.length > 1
  return operands.length > 0 && first !== BunCommand.test && first !== BunCommand.install
}

function flagParts(flag: string): { readonly name: string; readonly attached: string | undefined } {
  const equals = flag.indexOf("=")
  if (equals < 0) return { name: flag, attached: undefined }
  return { name: flag.slice(0, equals), attached: flag.slice(equals + 1) }
}

function flagKind(tool: Tool, name: string): FlagKind | undefined {
  return Object.hasOwn(FLAGS[tool], name) ? FLAGS[tool][name] : undefined
}

/** Why a flag is not modelled: stdin, an unknown flag, a workspace filter, or an attached code value. */
function flagRefusal(
  flag: string,
  kind: FlagKind | undefined,
  attached: string | undefined,
): boolean {
  if (flag === "-" || kind === undefined || kind === FlagKind.filter) return true
  return attached !== undefined && SEPARATE_VALUE_KINDS.has(kind)
}

function applyFlag(
  parsed: Arguments,
  name: string,
  kind: FlagKind,
  value: Word | undefined,
  cwd: string,
) {
  parsed.flags.add(name)
  if (kind === FlagKind.none) return
  if (value === undefined || (name === Flag.cwd && value.expands)) parsed.refused = name
  else if (name === Flag.cwd) parsed.directory = join(cwd, value.text)
  else if (kind === FlagKind.inline) parsed.inline = value
  else if (kind === FlagKind.preload) parsed.preloads.push(value)
}

function parseArguments(tool: Tool, args: readonly Word[], cwd: string): Arguments {
  const parsed: Arguments = {
    directory: cwd,
    inline: undefined,
    refused: undefined,
    operands: [],
    flags: new Set(),
    preloads: [],
  }
  for (let index = 0; index < args.length && parsed.refused === undefined; index++) {
    if (entryReached(tool, parsed.operands, parsed.flags)) break
    const word = args[index]!
    if (!word.text.startsWith("-") || word.expands) {
      parsed.operands.push(word)
      continue
    }
    const { name, attached } = flagParts(word.text)
    const kind = flagKind(tool, name)
    if (kind === undefined || flagRefusal(word.text, kind, attached)) {
      parsed.refused = word.text
      break
    }
    const separate = kind !== FlagKind.none && attached === undefined
    const value = separate ? args[++index] : { text: attached ?? "", expands: false, glob: false }
    applyFlag(parsed, name, kind, value, cwd)
  }
  return parsed
}

interface Invocation {
  readonly tool: Tool
  readonly command: string
  readonly directory: string
  readonly flags: ReadonlySet<string>
  readonly scope: Scope
}

async function toolCommand(
  tool: Tool,
  args: readonly Word[],
  command: string,
  scope: Scope,
): Promise<void> {
  if (scope.tainted !== undefined) return unresolved(scope, command, scope.tainted)
  const parsed = parseArguments(tool, args, scope.cwd ?? ".")
  if (scope.cwd === undefined && !directoryIndependent(tool, parsed)) {
    return unresolved(scope, command, "an earlier cd left the directory unknown")
  }
  if (parsed.refused !== undefined)
    return unresolved(scope, command, `the flag ${parsed.refused} is not modelled`)
  const invocation = { tool, command, directory: parsed.directory, flags: parsed.flags, scope }
  for (const preload of parsed.preloads) await entryFiles(preload, invocation)
  if (parsed.inline !== undefined) return inlineFiles(parsed.inline, invocation)
  await operandFiles(parsed.operands, invocation)
}

/**
 * Whether the invocation runs the same files from any directory: one file entry given as a
 * workspace-absolute path or a shell value, which resolves only when it is workspace-absolute.
 */
function directoryIndependent(tool: Tool, parsed: Arguments): boolean {
  const entry = parsed.operands[0]
  if (entry === undefined || parsed.inline !== undefined || parsed.preloads.length > 0) return false
  if (parsed.flags.has(Flag.cwd) || parsed.flags.has(Flag.test)) return false
  if (tool === Tool.bun && (Object.values(BunCommand) as string[]).includes(entry.text))
    return false
  return entry.expands || WORKSPACE_PATH.test(entry.text)
}

/** Workspace source the inline code of `-e` or `-p` imports or requires. */
function inlineFiles(code: Word, invocation: Invocation): void {
  const { scope } = invocation
  if (code.expands)
    return unresolved(scope, invocation.command, "the inline code is a shell expansion")
  const from = join(invocation.directory, "[eval].ts")
  const transpiler = new Bun.Transpiler({ loader: "ts" })
  for (const { path } of transpiler.scanImports(code.text)) {
    const target = resolveImport(scope.workspace, from, path)
    if (target) scope.launch.files.push(target)
  }
}

/** The file or package script an entry names. Node runs files only; Bun also runs scripts. */
async function entryFiles(entry: Word, invocation: Invocation): Promise<void> {
  const { scope, directory } = invocation
  const owner = dependencyName(directory)
  if (owner !== undefined)
    return unresolved(scope, invocation.command, "it runs a dependency", owner)
  const path = workspacePath(entry, directory)
  const dependency = path === undefined ? undefined : dependencyName(path)
  if (dependency !== undefined)
    return unresolved(scope, invocation.command, "it runs a dependency", dependency)
  if (path !== undefined && SCRIPT_FILE.test(path) && scope.workspace.files.has(path)) {
    scope.launch.files.push(path)
    return
  }
  const scripts =
    invocation.tool === Tool.bun ? record(manifest(scope.workspace, directory).scripts ?? {}) : {}
  if (typeof scripts[entry.text] !== "string") {
    return unresolved(
      scope,
      invocation.command,
      "the entry is neither a tracked file nor a package script",
      entry.text,
    )
  }
  for (const name of [`pre${entry.text}`, entry.text, `post${entry.text}`]) {
    const script = scripts[name]
    if (typeof script === "string") await packageScript(script, directory, scope)
  }
}

async function packageScript(script: string, directory: string, scope: Scope): Promise<void> {
  await scanScript(script, { ...scope, cwd: directory, depth: scope.depth + 1 })
}

/** Files a `bun test` path filter selects: a shell glob, an explicit path, or a substring of paths. */
function testFilterMatches(
  filter: Word,
  directory: string,
  candidates: readonly string[],
): string[] {
  const path = workspacePath(filter, directory)
  if (path === undefined) return []
  if (filter.glob) return candidates.filter((file) => new Glob(path).match(file))
  const explicit = /^\.{0,2}\//.test(filter.text) && SCRIPT_FILE.test(path)
  return explicit
    ? candidates.filter((file) => file === path)
    : candidates.filter((file) => file.includes(path))
}

/** Test files `bun test` runs: every test file under its directory, or those its filters select. */
function bunTestFiles(filters: readonly Word[], invocation: Invocation): void {
  const { directory, scope } = invocation
  const under = directory === "." ? "" : `${directory}/`
  const tracked = Array.from(scope.workspace.files).filter((path) => path.startsWith(under))
  const tests = tracked.filter((path) => TEST_FILE.test(path))
  if (filters.length === 0) scope.launch.files.push(...tests)
  for (const filter of filters) {
    const explicit = /^\.{0,2}\//.test(filter.text) || filter.glob
    const matches = testFilterMatches(filter, directory, explicit ? tracked : tests)
    if (matches.length === 0)
      unresolved(
        scope,
        invocation.command,
        `the test filter ${filter.text} matches no tracked file`,
      )
    scope.launch.files.push(...matches)
  }
}

/** Files `node --test` runs: each operand is a tracked file or a glob over tracked files. */
function nodeTestFiles(patterns: readonly Word[], invocation: Invocation): void {
  const { directory, scope } = invocation
  if (patterns.length === 0)
    return unresolved(scope, invocation.command, "node --test without files is not modelled")
  for (const pattern of patterns) {
    const path = workspacePath(pattern, directory)
    const glob = path === undefined ? undefined : new Glob(path)
    const files =
      glob === undefined ? [] : Array.from(scope.workspace.files).filter((file) => glob.match(file))
    if (files.length === 0)
      unresolved(scope, invocation.command, `${pattern.text} matches no tracked file`)
    scope.launch.files.push(...files.filter((file) => SCRIPT_FILE.test(file)))
  }
}

/** Lifecycle scripts Bun runs around installing or packing, unless told to ignore them. */
async function lifecycleFiles(
  invocation: Invocation,
  names: readonly string[],
  workspaces: boolean,
) {
  const { directory, scope } = invocation
  if (invocation.flags.has(Flag.ignoreScripts)) return
  const directories =
    workspaces && directory === "."
      ? ["."].concat(Array.from(packageDirectories(scope.workspace).values()))
      : [directory]
  for (const packageDirectory of directories) {
    const scripts = record(manifest(scope.workspace, packageDirectory).scripts ?? {})
    for (const name of names) {
      const script = scripts[name]
      if (typeof script === "string") await packageScript(script, packageDirectory, scope)
    }
  }
}

/** Files the operands of an invocation run: tests, lifecycle scripts, or one entry. */
async function operandFiles(operands: readonly Word[], invocation: Invocation): Promise<void> {
  const { tool, scope, command } = invocation
  const [first, ...rest] = operands
  if (tool === Tool.node && invocation.flags.has(Flag.test))
    return nodeTestFiles(operands, invocation)
  if (first === undefined && invocation.flags.has(Flag.version)) return
  if (first === undefined) return unresolved(scope, command, "it runs code from stdin or no entry")
  if (tool === Tool.node) return entryFiles(first, invocation)
  if (first.text === BunCommand.test) return bunTestFiles(rest, invocation)
  if (first.text === BunCommand.install) return lifecycleFiles(invocation, INSTALL_SCRIPTS, true)
  if (first.text === BunCommand.pm && rest[0]?.text === BunCommand.pack) {
    return lifecycleFiles(invocation, PACK_SCRIPTS, false)
  }
  const entry = first.text === BunCommand.run ? rest[0] : first
  if (entry === undefined) return unresolved(scope, command, "bun run names no script")
  await entryFiles(entry, invocation)
}

/** One step's launch: `conditions` are the `if:` expressions, outermost first, that gate it. */
export interface StepLaunch {
  readonly index: number
  readonly name: string
  readonly conditions: readonly unknown[]
  readonly launch: Launch
}

interface StepContext {
  readonly workspace: Workspace
  readonly index: number
  readonly name: string
  readonly conditions: readonly unknown[]
  readonly directory: string
  readonly shell: string
  readonly tainted: string | undefined
  readonly depth: number
}

function defaultsOf(value: unknown): Record<string, unknown> {
  return isRecord(value) && isRecord(value.run) ? value.run : {}
}

function setsOptions(env: unknown): boolean {
  return isRecord(env) && Object.keys(env).some((name) => OPTIONS_VARIABLES.test(name))
}

/** Every run script of a job's steps, local composite actions expanded, resolved in order. */
export async function jobLaunches(
  workspace: Workspace,
  workflow: Record<string, unknown>,
  job: Record<string, unknown>,
): Promise<StepLaunch[]> {
  const defaults = { ...defaultsOf(workflow.defaults), ...defaultsOf(job.defaults) }
  const steps = Array.isArray(job.steps) ? job.steps.map(record) : []
  const launches: StepLaunch[] = []
  const jobSetsOptions = setsOptions(workflow.env) || setsOptions(job.env)
  let tainted = jobSetsOptions ? "the workflow or job sets NODE_OPTIONS or BUN_OPTIONS" : undefined
  for (const [index, step] of steps.entries()) {
    const context = {
      workspace,
      index,
      name: text(step.name) || text(step.uses),
      conditions: [step.if],
      directory: text(defaults["working-directory"]) || ".",
      shell: text(defaults.shell) || "bash",
      tainted,
      depth: 0,
    }
    if (OPTIONS_VARIABLES.test(text(step.run)))
      tainted = "an earlier step sets NODE_OPTIONS or BUN_OPTIONS"
    launches.push(...(await stepLaunches(step, context)))
  }
  return launches
}

function stepTaint(
  step: Record<string, unknown>,
  inherited: string | undefined,
): string | undefined {
  if (setsOptions(step.env) || OPTIONS_VARIABLES.test(text(step.run))) {
    return "the step sets NODE_OPTIONS or BUN_OPTIONS"
  }
  return inherited
}

function single(context: StepContext, launch: Launch): StepLaunch[] {
  return [{ index: context.index, name: context.name, conditions: context.conditions, launch }]
}

function unresolvedLaunch(command: string, reason: string): Launch {
  return { files: [], unresolved: [{ command, reason }] }
}

async function stepLaunches(
  step: Record<string, unknown>,
  context: StepContext,
): Promise<StepLaunch[]> {
  const tainted = stepTaint(step, context.tainted)
  const uses = text(step.uses)
  if (uses.startsWith("./")) return actionLaunches(uses, { ...context, tainted })
  if (typeof step.run !== "string") return []
  const shell = text(step.shell) || context.shell
  if (!SHELLS.has(shell.split(" ")[0]!)) {
    return single(
      context,
      unresolvedLaunch(step.run.split("\n")[0]!, `the ${shell} shell is not modelled`),
    )
  }
  const directory = normalize(text(step["working-directory"]) || context.directory)
  return single(context, await scriptLaunch(context.workspace, step.run, directory, tainted))
}

/** A local action's steps when it is composite; any other local action is unresolved. */
async function actionLaunches(uses: string, context: StepContext): Promise<StepLaunch[]> {
  if (context.depth > MAX_DEPTH) throw new Error(`Actions nest too deeply: ${uses}`)
  const directory = normalize(uses)
  const files = [`${directory}/action.yml`, `${directory}/action.yaml`]
  const path = files.find((file) => context.workspace.files.has(file))
  const action = path === undefined ? {} : record(YAML.parse(context.workspace.read(path)))
  const runs = isRecord(action.runs) ? action.runs : {}
  if (runs.using !== "composite" || !Array.isArray(runs.steps)) {
    return single(context, unresolvedLaunch(uses, `the local action ${uses} is not composite`))
  }
  const launches: StepLaunch[] = []
  for (const inner of runs.steps.map(record)) {
    const label = text(inner.name) || text(inner.uses) || "run"
    const conditions =
      inner.if === undefined ? context.conditions : context.conditions.concat(inner.if)
    const depth = context.depth + 1
    const innerContext = { ...context, name: `${context.name} › ${label}`, conditions, depth }
    launches.push(
      ...(await stepLaunches(inner, { ...innerContext, shell: "bash", directory: "." })),
    )
  }
  return launches
}
