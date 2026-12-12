import { forEachChild, parse, type Command, type SyntaxNode } from "unbash"

// These CI utilities consume data. Unknown executables may forward commands and must be checked.
const utilities = new Set(
  `
  [ : awk break cargo cat cc chmod cmake continue cp curl
  cut date df dirname echo exit export file gh git grep install
  jq kill ln local mapfile mkdir mktemp mountpoint mv ninja printf
  pwd python3 read return rm rustfmt sccache sed set sha256sum shopt
  skopeo sort tail tar tee test true wait astro standards tsc
  node_modules/.bin/standards ../../node_modules/.bin/standards
`
    .trim()
    .split(/\s+/),
)

const externalTools = [
  /^sudo (?:-n dmesg|sysctl|sed|(?:env DEBIAN_FRONTEND=noninteractive )?apt-get) /,
  /^bunx playwright install(?:-deps)? /,
  /^command -v /,
  /^\. \/etc\/os-release$/,
  /^(?:\$HOME\/downloader\/bin\/wasmtime|\$RUNNER_TEMP\/sccache-bin\/sccache|\.build\/binaryen-version_133\/bin\/wasm-opt) --version$/,
  /^trap (?:rm -r?f (?:-- )?"\$\w+"|cleanup|-|exit \d+) (?:EXIT|INT|TERM)\b/,
]

export function unsupported(command: string): never {
  throw new Error(
    `Cannot resolve ${command}. Use a literal Bun or Node entry and working-directory.`,
  )
}

const functions = new Set([
  "any",
  "pick",
  "require_bool",
  "require_derived",
  "check_conditional",
  "record_job",
  "cleanup",
])

function shellCommands(script: string) {
  const tree = parse(script)
  const commands: Command[] = []
  function visit(node: SyntaxNode) {
    if (node.type === "Script" && node.errors?.length) unsupported(node.errors[0]!.message)
    if (node.type === "Function" && !functions.has(node.name.value)) unsupported(node.name.text)
    if (node.type === "Command" && node.name) commands.push(node)
    forEachChild(node, visit)
  }
  visit(tree)
  return commands
}

export const standardsPublisher = "${{ runner.temp }}/standards-cli/package/dist/cli.js"
export const workspace = "$GITHUB_WORKSPACE/"
export const cacheWrapper = "scripts/with-build-cache.sh"
export const oracleWrapper = "packages/coreutils/scripts/provision-native-date.sh"

function invocation(command: Command, source: string) {
  const tool = command.name!.value
  const args = command.args.map((arg) => (arg.type === "Word" ? arg.value : arg.text))
  const line = [tool].concat(args).join(" ")
  if (externalTools.some((pattern) => pattern.test(line))) return
  if (tool === "cd" && (args[0] === "$RUNNER_TEMP" || source.endsWith(".sh"))) return
  if (source === cacheWrapper && (line === "$@" || line === "exec $@")) return
  if (
    source === oracleWrapper &&
    line === "setsid timeout --kill-after=5s 600s node $here/build-native-date-oracle.ts $@"
  )
    return ["node", workspace + "packages/coreutils/scripts/build-native-date-oracle.ts"]
  if (
    tool === "timeout" &&
    source === standardsPublisher &&
    /^(?:15 env -u GITHUB_JOB -u GITHUB_RUN_ATTEMPT|240) node \$STANDARDS_CLI /.test(args.join(" "))
  )
    return
  if (tool !== "bun" && tool !== "node" && tool !== "bash") unsupported(line)
  const index = args.findIndex((arg) => arg === "-e" || (tool === "node" && arg === "-p"))
  if (index >= 0 && !/^'[^']*'$/.test(command.args[index + 1]?.text ?? "")) unsupported(line)
  return [tool].concat(args)
}

/** Visit every branch and substitution. A directory change makes all relative launches ambiguous. */
export function invocations(script: string, source = ""): string[][] {
  if (/\b(?:BUN|NODE)_OPTIONS\b/.test(script)) unsupported(script)
  const commands = shellCommands(script)
  const changesDirectory = commands.some((command) => command.name?.value === "cd")
  const calls: string[][] = []
  for (const command of commands) {
    const tool = command.name!.value
    if (utilities.has(tool) || functions.has(tool)) continue
    const call = invocation(command, source)
    if (!call) continue
    if (changesDirectory && !call[1]?.startsWith(workspace)) unsupported(call.join(" "))
    calls.push(call)
  }
  return calls
}
