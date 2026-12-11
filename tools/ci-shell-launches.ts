// What a shell script runs through bun or node. The script is parsed with sh-syntax and each
// command is resolved to the tracked workspace files it executes. A form the resolver does not
// model is reported as unresolved, never guessed.
//
// The resolver catches honest mistakes in our own scripts. It does not defend against deliberate
// evasion, and these stay outside a static scan: programs that start bun or node themselves
// (cargo runners, build scripts, a script's own child processes), commands put on PATH through
// $GITHUB_PATH, bundled output, imports computed at run time and untracked modules.
import { Glob } from "bun"
import { basename, join, normalize } from "node:path"
import {
  BinCmdOperator,
  parse,
  type BinaryCmd,
  type CallExpr,
  type FuncDecl,
  type Word as ShellWord,
  type WordPart,
} from "sh-syntax"
import {
  isRecord,
  manifest,
  packageDirectories,
  record,
  resolveImport,
  SCRIPT_FILE,
  trackedDirectory,
  type Workspace,
} from "./ci-workspace.ts"

/** Commands the resolver follows, and the subcommands of Bun it models. */
export const Tool = { bun: "bun", node: "node" } as const
export type Tool = (typeof Tool)[keyof typeof Tool]
const BunCommand = { run: "run", test: "test", install: "install", pm: "pm", pack: "pack" } as const

/** Bun's own commands, which never run a package script of the same name. */
const BUN_BUILTINS = new Set([
  "a",
  "add",
  "audit",
  "build",
  "c",
  "ci",
  "completions",
  "create",
  "exec",
  "i",
  "info",
  "init",
  "link",
  "outdated",
  "patch",
  "publish",
  "remove",
  "repl",
  "rm",
  "unlink",
  "update",
  "upgrade",
  "why",
  "x",
])

/** Commands that run a package other than through bun or node, which the resolver does not model. */
const PACKAGE_RUNNERS = [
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
]
/** Package runners whose first operand names the package they run. */
const PACKAGE_EXECUTORS = new Set(["npx", "pnpx", "bunx"])
const RUNNERS = PACKAGE_RUNNERS.concat(Tool.bun, Tool.node)
/** A runner named as a whole shell word inside an argument, as in `sh -c 'bun x'`. */
const RUNNER_WORD = new RegExp(`(?:^|[\\s;&|('"\`=])(?:${RUNNERS.join("|")})(?=$|[\\s;&|)'"\`])`)

/** Shells whose script files the resolver scans; any other shell is unresolved. */
const Shell = { bash: "bash", sh: "sh" } as const
export const DEFAULT_SHELL = Shell.bash
export const SCANNED_SHELLS = new Set<string>(Object.values(Shell))
const SHELLS = new Set(
  Array.from(SCANNED_SHELLS).concat("dash", "zsh", "ksh", "mksh", "ash", "fish", "pwsh", "csh"),
)
/** A short option cluster with `c`, which runs a string: `-c`, `-ec`, `-lc`. */
const STRING_OPTION = /^-[A-Za-z]*c[A-Za-z]*$/

const OPTIONS_VARIABLES = /\b(?:NODE|BUN)_OPTIONS\b/
const OPTIONS_REASON = "the script sets NODE_OPTIONS or BUN_OPTIONS"
const STDIN = "-"

/** Shell builtins and commands with their own handling. */
const Builtin = {
  alias: "alias",
  command: "command",
  eval: "eval",
  trap: "trap",
  cd: "cd",
  pushd: "pushd",
  popd: "popd",
  source: "source",
  dot: ".",
  shift: "shift",
  set: "set",
} as const
/** `set` options, and the cluster ending in `o` whose next word names an option. */
const SET_OPTION = /^[-+]/
const SET_NAMED = /^[-+][A-Za-z]*o$/
/** The `env` wrapper, whose options and assignments have their own handling. */
const ENV = "env"
/** The option that ends a command's options, as in `trap -- action SIG`. */
const END_OF_OPTIONS = "--"
const LOOKUP_FLAGS = new Set(["-v", "-V"])
/** Trap actions that run nothing: reset, ignore, or list. */
const INERT_TRAP_ACTIONS = new Set([STDIN, "", "-l", "-p"])

/** Commands that run the command after their own options, with the options that take a value. */
const WRAPPERS: Readonly<
  Record<string, { readonly values: readonly string[]; readonly operands: number }>
> = {
  [Builtin.command]: { values: [], operands: 0 },
  [ENV]: { values: ["-u", "--unset"], operands: 0 },
  timeout: { values: ["-s", "--signal", "-k", "--kill-after"], operands: 1 },
  exec: { values: ["-a"], operands: 0 },
  nice: { values: ["-n", "--adjustment"], operands: 0 },
  nohup: { values: [], operands: 0 },
  time: { values: ["-o", "--output", "-f", "--format"], operands: 0 },
  setsid: { values: [], operands: 0 },
}
/** `env` options that change what or where the wrapped command runs, long or in a short cluster. */
const ENV_REFUSED = new Set(["--chdir", "--split-string"])
const ENV_REFUSED_CLUSTER = /^-[A-Za-z]*[CS]/

/** Tool flags the resolver acts on, beyond classifying them. */
const Flag = {
  cwd: "--cwd",
  test: "--test",
  version: "--version",
  ignoreScripts: "--ignore-scripts",
} as const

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

const SHELL_FILE = /\.(?:sh|bash)$/
const TEST_FILE = /[._](test|spec)\.[cm]?[jt]sx?$/
const WORKSPACE_PATH = /^\$\{?GITHUB_WORKSPACE\}?(?:\/|$)/
/** A word that is one positional parameter or all of them: `"$@"`, `$*`, `"$1"`. */
const POSITIONAL = /^\$(?:[@*]|[1-9])$/
const ALL_POSITIONAL = /^\$[@*]$/
/** Operators whose sides run in their own subshells. */
const PIPES = new Set<number>([BinCmdOperator.Pipe, BinCmdOperator.PipeAll])
/** Syntax that runs in its own subshell. */
const SUBSHELLS = new Set(["Subshell", "CmdSubst", "ProcSubst"])
/** Compound commands whose body may run any number of times, or not at all. */
const BRANCHES = new Set(["IfClause", "WhileClause", "ForClause", "CaseClause"])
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

/** A command the resolver cannot follow; `entry` names what it runs when that is known. */
export interface Unresolved {
  readonly command: string
  readonly reason: string
  readonly entry?: string
}

/**
 * What a script runs: the files it reaches and the commands it cannot follow. `setsOptions` is
 * set when the script mentions NODE_OPTIONS or BUN_OPTIONS, which may reach later steps.
 */
export interface Launch {
  readonly files: string[]
  readonly unresolved: Unresolved[]
  setsOptions: boolean
}

/** A shell word with quotes removed: `expands` for a `$` expansion, `glob` for unquoted patterns. */
interface Word {
  readonly text: string
  readonly expands: boolean
  readonly glob: boolean
}

/** Where a script runs and what it may run: `cwd` is undefined after an unmodelled `cd`. */
interface Scope {
  readonly workspace: Workspace
  readonly launch: Launch
  readonly depth: number
  /** Functions the shell has defined, by name; a body is scanned where it is called. */
  readonly functions: Map<string, FuncDecl>
  /** Functions being called, so a recursive call is refused rather than followed. */
  readonly calling: ReadonlySet<string>
  /** The script's or function's positional parameters, or undefined when they are not known. */
  args: readonly Word[] | undefined
  /** Why every bun or node command here is unresolved, such as NODE_OPTIONS in the environment. */
  tainted: string | undefined
  cwd: string | undefined
}

/** Records a command the scan cannot follow, once however many paths reach it. */
function unresolved(scope: Scope, command: string, reason: string, entry?: string): void {
  const known = scope.launch.unresolved.some(
    (other) => other.command === command && other.reason === reason && other.entry === entry,
  )
  if (known) return
  scope.launch.unresolved.push(
    entry === undefined ? { command, reason } : { command, reason, entry },
  )
}

/** Removes the backslashes the shell removes: any escape outside quotes, fewer inside them. */
function unescape(value: string, quoted: boolean): string {
  const escape = quoted ? /\\([$`"\\\n])/g : /\\(.|\n)/g
  return value.replaceAll(escape, (_, char: string) => (char === "\n" ? "" : char))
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
  if (part.type === "Lit") {
    return {
      text: unescape(part.value, quoted),
      expands: false,
      glob: !quoted && /[*?[]/.test(part.value),
    }
  }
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

/**
 * A path relative to the root, or undefined when it depends on a shell value, leaves the root, or
 * is relative to an unknown directory.
 */
function workspacePath(word: Word, directory: string | undefined): string | undefined {
  const absolute = WORKSPACE_PATH.test(word.text)
  const rest = absolute ? word.text.replace(WORKSPACE_PATH, "") : word.text
  if ((word.expands && rest.includes("$")) || (!absolute && rest.startsWith("/"))) return undefined
  const base = absolute ? "." : directory
  if (base === undefined) return undefined
  const path = normalize(join(base, rest)).replace(/\/$/, "")
  return path === ".." || path.startsWith("../") || path.startsWith("/") ? undefined : path
}

/** Replaces GitHub expressions, which the runner substitutes before the shell parses the script. */
export function substituteExpressions(script: string): string {
  return script.replaceAll(EXPRESSION, (_, expression: string) =>
    expression.trim() === "github.workspace" ? "$GITHUB_WORKSPACE" : "$GITHUB_EXPRESSION",
  )
}

/**
 * A step's `working-directory` relative to the root, or undefined when it is a shell value, leaves
 * the root, or holds no tracked file.
 */
export function stepDirectory(workspace: Workspace, value: string): string | undefined {
  if (value === "") return "."
  const word = { text: substituteExpressions(value), expands: value.includes("$"), glob: false }
  const path = workspacePath(word, ".")
  return path !== undefined && trackedDirectory(workspace, path) ? path : undefined
}

/** Files a shell script runs through bun or node, starting in `cwd`. */
export async function scriptLaunch(
  workspace: Workspace,
  script: string,
  cwd: string | undefined,
  tainted?: string,
): Promise<Launch> {
  const launch: Launch = { files: [], unresolved: [], setsOptions: false }
  await scanScript(script, {
    workspace,
    launch,
    depth: 0,
    functions: new Map(),
    calling: new Set(),
    args: undefined,
    tainted,
    cwd,
  })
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
  if (OPTIONS_VARIABLES.test(script)) {
    scope.launch.setsOptions = true
    scope.tainted = OPTIONS_REASON
  }
  await visit(file.stmts, scope)
}

/** A scope for a script or function body. */
function nested(scope: Scope, overrides: Partial<Scope>): Scope {
  return { ...scope, depth: scope.depth + 1, ...overrides }
}

function isCall(node: unknown): node is CallExpr {
  return isRecord(node) && node.type === "CallExpr"
}
function isFunction(node: unknown): node is FuncDecl {
  return isRecord(node) && node.type === "FuncDecl"
}
function isBinary(node: unknown): node is BinaryCmd {
  return isRecord(node) && node.type === "BinaryCmd"
}

/**
 * Visits shell syntax in source order. Subshells and substitutions get their own working directory
 * and arguments, code that may not run leaves them unknown, and a function body is scanned where
 * it is called.
 */
async function visit(node: unknown, scope: Scope): Promise<void> {
  if (Array.isArray(node)) {
    for (const child of node) await visit(child, scope)
    return
  }
  if (isCall(node)) return visitCall(node, scope)
  if (isFunction(node)) return defineFunction(node, scope)
  if (isBinary(node)) return visitBinary(node, scope)
  if (!isRecord(node)) return
  if (SUBSHELLS.has(String(node.type))) return visitChildren(node, { ...scope })
  if (BRANCHES.has(String(node.type))) return branch(scope, (copy) => visitChildren(node, copy))
  await visitChildren(node, scope)
}

async function visitChildren(node: Record<string, unknown>, scope: Scope): Promise<void> {
  for (const [key, child] of Object.entries(node)) {
    if (key !== "type") await visit(child, scope)
  }
}

/** Each side of a pipeline runs in a subshell; the right side of `&&` or `||` may not run. */
async function visitBinary(node: BinaryCmd, scope: Scope): Promise<void> {
  if (PIPES.has(node.op)) {
    await visit(node.x, { ...scope })
    return visit(node.y, { ...scope })
  }
  await visit(node.x, scope)
  await branch(scope, (copy) => visit(node.y, copy))
}

/** Code that may run or not: a directory or argument change in it leaves that unknown after. */
async function branch(scope: Scope, run: (copy: Scope) => Promise<void>): Promise<void> {
  const copy = { ...scope }
  await run(copy)
  if (copy.cwd !== scope.cwd) scope.cwd = undefined
  if (copy.args !== scope.args) scope.args = undefined
  scope.tainted = copy.tainted
}

function defineFunction(node: FuncDecl, scope: Scope): void {
  const name = node.name?.value
  if (name !== undefined) scope.functions.set(name, node)
}

async function visitCall(call: CallExpr, scope: Scope): Promise<void> {
  for (const assign of call.assigns) await visit(assign.value, scope)
  for (const word of call.args) await visit(word, scope)
  const words = call.args.flatMap((word) => positionalWords(shellWord(word), scope.args))
  if (words.length > 0) await commandWords(words, words.map((word) => word.text).join(" "), scope)
}

/** The arguments a positional parameter such as `"$@"` or `"$1"` stands for, when they are known. */
function positionalWords(word: Word, args: readonly Word[] | undefined): readonly Word[] {
  if (args === undefined || !word.expands || !POSITIONAL.test(word.text)) return [word]
  if (ALL_POSITIONAL.test(word.text)) return args
  const position = Number(word.text.slice(1))
  return args.slice(position - 1, position)
}

/** Why a wrapper's option is not modelled, if it is not. */
function wrapperRefusal(wrapper: string, word: string): string | undefined {
  if (wrapper !== ENV) return undefined
  if (ENV_REFUSED.has(word.split("=")[0]!) || ENV_REFUSED_CLUSTER.test(word)) {
    return `the wrapper option ${wrapper} ${word} is not modelled`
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
    if (name === ENV && /^\w+=/.test(word)) continue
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
    const lookup =
      words[index]!.text === Builtin.command && LOOKUP_FLAGS.has(words[index + 1]?.text ?? "")
    if (lookup) return { words: [] }
    const next = skipWrapper(words, index)
    if (typeof next === "string") return { words, refused: next }
    index = next
  }
  return { words: words.slice(index) }
}

type Handler = (words: readonly Word[], command: string, scope: Scope) => void | Promise<void>

const unresolvedBecause =
  (reason: string): Handler =>
  (_words, command, scope) =>
    unresolved(scope, command, reason)

/** How each command the resolver models is followed. Any other command has its arguments checked. */
const HANDLERS: Readonly<Record<string, Handler>> = {
  [Tool.bun]: (words, command, scope) => toolCommand(Tool.bun, words.slice(1), command, scope),
  [Tool.node]: (words, command, scope) => toolCommand(Tool.node, words.slice(1), command, scope),
  [Builtin.cd]: changeDirectory,
  [Builtin.pushd]: changeDirectory,
  [Builtin.popd]: changeDirectory,
  [Builtin.source]: sourceCommand,
  [Builtin.dot]: sourceCommand,
  [Builtin.shift]: shiftArguments,
  [Builtin.set]: setArguments,
  [Builtin.eval]: unresolvedBecause("eval runs computed code"),
  [Builtin.alias]: (words, command, scope) => {
    if (words.length > 1) unresolved(scope, command, "alias can rename a command")
  },
  [Builtin.trap]: trapCommand,
  ...Object.fromEntries(Array.from(SHELLS, (shell) => [shell, shellCommand])),
  ...Object.fromEntries(PACKAGE_RUNNERS.map((runner) => [runner, packageRunner])),
}

async function commandWords(all: readonly Word[], command: string, scope: Scope): Promise<void> {
  const { words, refused } = unwrap(all)
  if (refused !== undefined) return unresolved(scope, command, refused)
  const name = words[0]
  if (name === undefined) return
  if (name.expands || (name.glob && name.text !== "[")) {
    return unresolved(scope, command, "the command name is a shell expansion or pattern", name.text)
  }
  const called = scope.functions.get(name.text)
  if (called !== undefined) return callFunction(called, words, command, scope)
  if (name.text.includes("/")) return scriptFile(words, command, scope, false)
  const handler = HANDLERS[basename(name.text)] ?? otherCommand
  await handler(words, command, scope)
}

/** A command the resolver does not model, which may run an argument naming a runner or script. */
function otherCommand(words: readonly Word[], command: string, scope: Scope): void {
  for (const word of words.slice(1)) {
    const runs = argumentRuns(word, scope)
    if (runs !== undefined) return unresolved(scope, command, `its argument ${word.text} ${runs}`)
  }
}

/** What an argument of an unmodelled command names that the command could run. */
function argumentRuns(word: Word, scope: Scope): string | undefined {
  const program = basename(word.text)
  if (RUNNER_WORD.test(word.text) || RUNNERS.includes(program)) return "names a runner"
  if (SHELLS.has(program)) return "names a shell"
  const path = workspacePath(word, scope.cwd)
  const script = path !== undefined && (SHELL_FILE.test(path) || SCRIPT_FILE.test(path))
  return script && scope.workspace.files.has(path) ? "names a tracked script" : undefined
}

/** A function runs in the caller's shell with its own arguments; its directory and taint carry back. */
async function callFunction(
  node: FuncDecl,
  words: readonly Word[],
  command: string,
  scope: Scope,
): Promise<void> {
  const name = words[0]!.text
  if (scope.calling.has(name)) return unresolved(scope, command, "the function calls itself")
  const calling = new Set(scope.calling).add(name)
  const body = nested(scope, { args: words.slice(1), calling })
  await visit(node.body, body)
  scope.cwd = body.cwd
  scope.tainted = body.tainted
}

/** A package runner; an executor's entry names the package it runs, as `bunx playwright`. */
function packageRunner(words: readonly Word[], command: string, scope: Scope): void {
  const program = basename(words[0]!.text)
  const operand = words.slice(1).find((word) => !word.text.startsWith("-"))
  const entry =
    PACKAGE_EXECUTORS.has(program) && operand !== undefined
      ? `${program} ${operand.text}`
      : undefined
  unresolved(scope, command, `${program} runs packages the scan does not model`, entry)
}

/** The first operand of a builtin, after an optional `--`. */
function firstOperand(words: readonly Word[]): Word | undefined {
  return words[1]?.text === END_OF_OPTIONS ? words[2] : words[1]
}

function changeDirectory(words: readonly Word[], _command: string, scope: Scope): void {
  const target = firstOperand(words)
  const absolute =
    words[0]!.text !== Builtin.popd && target !== undefined && WORKSPACE_PATH.test(target.text)
  scope.cwd = absolute ? workspacePath(target, ".") : undefined
}

/** `shift [n]` drops leading positional parameters; a computed count leaves them unknown. */
function shiftArguments(words: readonly Word[], _command: string, scope: Scope): void {
  const count = words[1]?.text ?? "1"
  if (scope.args === undefined) return
  scope.args = /^\d+$/.test(count) ? scope.args.slice(Number(count)) : undefined
}

/** `set -- …` replaces the positional parameters; another operand leaves them unknown. */
function setArguments(words: readonly Word[], _command: string, scope: Scope): void {
  const end = words.findIndex((word) => word.text === END_OF_OPTIONS)
  if (end > 0) {
    scope.args = words.slice(end + 1)
    return
  }
  const operand = words.some(
    (word, index) =>
      index > 0 && !SET_OPTION.test(word.text) && !SET_NAMED.test(words[index - 1]!.text),
  )
  if (operand) scope.args = undefined
}

/** A trap's action runs when a signal arrives, in whatever directory the shell is in then. */
async function trapCommand(words: readonly Word[], command: string, scope: Scope): Promise<void> {
  const action = firstOperand(words)
  if (action === undefined || INERT_TRAP_ACTIONS.has(action.text)) return
  if (action.expands) return unresolved(scope, command, "the trap action is a shell expansion")
  await scanScript(action.text, nested(scope, { cwd: undefined }))
}

/** A shell running a script file; a `-c` string or stdin is unresolved, as is any other shell. */
async function shellCommand(words: readonly Word[], command: string, scope: Scope): Promise<void> {
  const shell = basename(words[0]!.text)
  if (words.some((word) => STRING_OPTION.test(word.text))) {
    return unresolved(scope, command, `${shell} runs a command string`)
  }
  if (!SCANNED_SHELLS.has(shell))
    return unresolved(scope, command, `the ${shell} shell is not modelled`)
  const at = words.findIndex((word, index) => index > 0 && !word.text.startsWith("-"))
  if (at < 0 || words[at]!.text === STDIN) {
    return unresolved(scope, command, "the shell reads its script from stdin")
  }
  return scriptFile(words.slice(at), command, scope, false)
}

async function sourceCommand(words: readonly Word[], command: string, scope: Scope): Promise<void> {
  if (words[1] === undefined) return unresolved(scope, command, "nothing is sourced")
  return scriptFile(words.slice(1), command, scope, true)
}

/**
 * The file `words[0]` names, run with the rest as its arguments. A tracked shell script is
 * scanned from the current directory. A sourced script runs in the caller's shell, so its
 * directory, functions, taint and, without arguments of its own, positional parameters carry back.
 */
async function scriptFile(
  words: readonly Word[],
  command: string,
  scope: Scope,
  sourced: boolean,
): Promise<void> {
  const file = words[0]!
  const path = workspacePath(file, scope.cwd)
  const dependency = path === undefined ? undefined : dependencyName(path)
  const scanned = path !== undefined && SHELL_FILE.test(path) && scope.workspace.files.has(path)
  if (dependency !== undefined || !scanned) {
    // A sourced file the scan cannot read may change the caller's directory.
    if (sourced) scope.cwd = undefined
    if (dependency !== undefined)
      return unresolved(scope, command, "it runs a dependency", dependency)
    return unresolved(
      scope,
      command,
      "it runs a file that is not a tracked shell script",
      file.text,
    )
  }
  const args = words.slice(1)
  if (!sourced) {
    const script = nested(scope, { functions: new Map(), calling: new Set(), args })
    return scanScript(scope.workspace.read(path), script)
  }
  const script = nested(scope, { args: args.length > 0 ? args : scope.args })
  await scanScript(scope.workspace.read(path), script)
  scope.cwd = script.cwd
  scope.tainted = script.tainted
  if (args.length === 0) scope.args = script.args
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
  directory: string | undefined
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

/** Whether a flag is not modelled: stdin, an unknown flag, a filter, or an attached code value. */
function flagRefusal(
  flag: string,
  kind: FlagKind | undefined,
  attached: string | undefined,
): boolean {
  if (flag === STDIN || kind === undefined || kind === FlagKind.filter) return true
  return attached !== undefined && SEPARATE_VALUE_KINDS.has(kind)
}

function applyFlag(parsed: Arguments, name: string, kind: FlagKind, value: Word | undefined) {
  parsed.flags.add(name)
  if (kind === FlagKind.none) return
  if (value === undefined) parsed.refused = name
  else if (name === Flag.cwd) changeToolDirectory(parsed, value)
  else if (kind === FlagKind.inline) parsed.inline = value
  else if (kind === FlagKind.preload) parsed.preloads.push(value)
}

/**
 * `--cwd` from the directory so far, or `$GITHUB_WORKSPACE`. A value that leaves the root or is
 * another shell value is refused; one relative to an unknown directory leaves it unknown.
 */
function changeToolDirectory(parsed: Arguments, value: Word): void {
  const directory = workspacePath(value, parsed.directory)
  if (directory === undefined && parsed.directory !== undefined) parsed.refused = Flag.cwd
  parsed.directory = directory
}

function parseArguments(tool: Tool, args: readonly Word[], cwd: string | undefined): Arguments {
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
    if (flagRefusal(word.text, kind, attached)) {
      parsed.refused = word.text
      break
    }
    const separate = kind !== FlagKind.none && attached === undefined
    const value = separate ? args[++index] : { text: attached ?? "", expands: false, glob: false }
    applyFlag(parsed, name, kind!, value)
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
  const parsed = parseArguments(tool, args, scope.cwd)
  if (parsed.refused !== undefined) {
    return unresolved(scope, command, `the flag ${parsed.refused} is not modelled`)
  }
  if (parsed.directory === undefined && !directoryIndependent(tool, parsed)) {
    return unresolved(scope, command, "the working directory is unknown")
  }
  const directory = parsed.directory ?? "."
  const invocation = { tool, command, directory, flags: parsed.flags, scope }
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
  if (parsed.flags.has(Flag.test)) return false
  if (tool === Tool.bun && (Object.values(BunCommand) as string[]).includes(entry.text)) {
    return false
  }
  return entry.expands || WORKSPACE_PATH.test(entry.text)
}

/** Workspace source the inline code of `-e` or `-p` imports or requires. */
function inlineFiles(code: Word, invocation: Invocation): void {
  const { scope } = invocation
  if (code.expands) {
    return unresolved(scope, invocation.command, "the inline code is a shell expansion")
  }
  const from = join(invocation.directory, "[eval].ts")
  const transpiler = new Bun.Transpiler({ loader: "ts" })
  for (const { path } of transpiler.scanImports(code.text)) {
    const target = resolveImport(scope.workspace, from, path)
    if (target) scope.launch.files.push(target)
  }
}

/** The file or package script an entry names. Node runs files only; Bun also runs scripts. */
async function entryFiles(entry: Word, invocation: Invocation): Promise<void> {
  const { scope, directory, command } = invocation
  const owner = dependencyName(directory)
  if (owner !== undefined) return unresolved(scope, command, "it runs a dependency", owner)
  const path = workspacePath(entry, directory)
  const dependency = path === undefined ? undefined : dependencyName(path)
  if (dependency !== undefined)
    return unresolved(scope, command, "it runs a dependency", dependency)
  if (path !== undefined && SCRIPT_FILE.test(path) && scope.workspace.files.has(path)) {
    scope.launch.files.push(path)
    return
  }
  const scripts =
    invocation.tool === Tool.bun ? record(manifest(scope.workspace, directory).scripts ?? {}) : {}
  if (typeof scripts[entry.text] !== "string") {
    const reason = "the entry is neither a tracked file nor a package script"
    return unresolved(scope, command, reason, entry.text)
  }
  for (const name of [`pre${entry.text}`, entry.text, `post${entry.text}`]) {
    const script = scripts[name]
    if (typeof script === "string") await packageScript(script, directory, scope)
  }
}

/** A package script runs in its own shell from the package directory. */
async function packageScript(script: string, directory: string, scope: Scope): Promise<void> {
  await scanScript(
    script,
    nested(scope, { functions: new Map(), calling: new Set(), args: undefined, cwd: directory }),
  )
}

/**
 * Files a `bun test` path filter selects: script files a shell glob or an explicit file path
 * names, or test files whose path contains the filter, as a directory or substring.
 */
function testFilterMatches(filter: Word, directory: string, tracked: readonly string[]): string[] {
  const path = workspacePath(filter, directory)
  if (path === undefined) return []
  const scripts = tracked.filter((file) => SCRIPT_FILE.test(file))
  if (filter.glob) {
    const glob = new Glob(path)
    return scripts.filter((file) => glob.match(file))
  }
  if (/^\.{0,2}\//.test(filter.text) && SCRIPT_FILE.test(path)) {
    return scripts.filter((file) => file === path)
  }
  return tracked.filter((file) => TEST_FILE.test(file) && file.includes(path))
}

/** Test files `bun test` runs: every test file under its directory, or those its filters select. */
function bunTestFiles(filters: readonly Word[], invocation: Invocation): void {
  const { directory, scope, command } = invocation
  const under = directory === "." ? "" : `${directory}/`
  const tracked = Array.from(scope.workspace.files).filter((path) => path.startsWith(under))
  if (filters.length === 0)
    scope.launch.files.push(...tracked.filter((path) => TEST_FILE.test(path)))
  for (const filter of filters) {
    const matches = testFilterMatches(filter, directory, tracked)
    if (matches.length === 0) {
      unresolved(scope, command, `the test filter ${filter.text} matches no tracked file`)
    }
    scope.launch.files.push(...matches)
  }
}

/** Files `node --test` runs: each operand is a tracked file or a glob over tracked files. */
function nodeTestFiles(patterns: readonly Word[], invocation: Invocation): void {
  const { directory, scope, command } = invocation
  if (patterns.length === 0) {
    return unresolved(scope, command, "node --test without files is not modelled")
  }
  for (const pattern of patterns) {
    const path = workspacePath(pattern, directory)
    const glob = path === undefined ? undefined : new Glob(path)
    const files =
      glob === undefined ? [] : Array.from(scope.workspace.files).filter((file) => glob.match(file))
    if (files.length === 0) unresolved(scope, command, `${pattern.text} matches no tracked file`)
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
  if (tool === Tool.node && invocation.flags.has(Flag.test)) {
    return nodeTestFiles(operands, invocation)
  }
  if (first === undefined && invocation.flags.has(Flag.version)) return
  if (first === undefined) return unresolved(scope, command, "it runs code from stdin or no entry")
  if (tool === Tool.node) return entryFiles(first, invocation)
  if (first.text === BunCommand.test) return bunTestFiles(rest, invocation)
  if (first.text === BunCommand.install) return lifecycleFiles(invocation, INSTALL_SCRIPTS, true)
  if (first.text === BunCommand.pm && rest[0]?.text === BunCommand.pack) {
    return lifecycleFiles(invocation, PACK_SCRIPTS, false)
  }
  if (BUN_BUILTINS.has(first.text)) {
    return unresolved(scope, command, `bun ${first.text} is a Bun command the scan does not model`)
  }
  const entry = first.text === BunCommand.run ? rest[0] : first
  if (entry === undefined) return unresolved(scope, command, "bun run names no script")
  await entryFiles(entry, invocation)
}
