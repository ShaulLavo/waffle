import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join, matchesGlob } from "node:path"
import { fileURLToPath } from "node:url"
import {
  cacheWrapper,
  invocations,
  oracleWrapper,
  unsupported,
  workspace,
} from "./ci-static-commands.ts"

const root = fileURLToPath(new URL("../", import.meta.url))
export const tracked = new Set(
  execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter(Boolean),
)
export const SCRIPT_FILE = /\.[cm]?[jt]sx?$/
const TEST_FILE = /[._](?:spec|test)\.[cm]?[jt]sx?$/
const MAX_SCRIPT_DEPTH = 8
const testValueFlags = new Set(["--timeout", "--test-name-pattern", "-t", "--reporter-outfile"])

function pathFrom(cwd: string, path: string) {
  if (path.startsWith(workspace)) {
    cwd = "."
    path = path.slice(workspace.length)
  }
  if (!path || path.startsWith("/") || path.includes("$")) unsupported(path)
  return join(cwd, path)
}

function testFiles(args: readonly string[], cwd: string): string[] {
  const files: string[] = []
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (testValueFlags.has(arg) && args[index + 1]) {
      index++
      continue
    }
    if (/^--(?:parallel=\d+|reporter=junit)$/.test(arg)) continue
    if (arg === "--update-timings" || /^--timings=[^\s]+$/.test(arg)) continue
    if (arg.startsWith("-")) unsupported(arg)
    const path = pathFrom(cwd, arg)
    const before = files.length
    for (const file of tracked) {
      if (!SCRIPT_FILE.test(file)) continue
      if (matchesGlob(file, path) || (file.startsWith(path + "/") && TEST_FILE.test(file)))
        files.push(file)
    }
    if (files.length === before) unsupported(arg)
  }
  if (!files.length) unsupported("test without a static file or directory")
  return files
}

function scriptsFor(cwd: string): Record<string, string> {
  const path = join(cwd, "package.json")
  if (!tracked.has(path)) unsupported(path)
  return JSON.parse(readFileSync(join(root, path), "utf8")).scripts ?? {}
}

function lifecycle(
  cwd: string,
  keys: readonly string[],
  depth: number,
  entry?: string,
  args: string[] = [],
) {
  const scripts = scriptsFor(cwd)
  if (entry && !scripts[entry]) unsupported(`${cwd}/package.json script ${entry}`)
  return keys.flatMap((key): string[] => {
    if (!scripts[key]) return []
    return launchedFiles(scripts[key]!, cwd, {
      depth: depth + 1,
      forwarded: key === entry ? args : [],
    })
  })
}

function inlineFiles(code: string, args: readonly string[]) {
  if (
    args.some((arg) => arg.startsWith("-")) ||
    !code ||
    /\b(?:require|import)\s*\(\s*[^'"\s]/.test(code)
  )
    unsupported(code)
  for (const { path } of new Bun.Transpiler({ loader: "js" }).scanImports(code)) {
    if (!path.startsWith("node:") && !path.endsWith(".json")) unsupported(path)
  }
  return []
}

function wrapperFiles(args: readonly string[], cwd: string, depth: number): string[] {
  const path = pathFrom(cwd, args[0] ?? "")
  if (
    !(path === oracleWrapper && args.length === 1) &&
    !(path === cacheWrapper && args[1] === "cargo" && args[2] === "test")
  )
    unsupported(args.join(" "))
  return invocations(readFileSync(join(root, path), "utf8"), path).flatMap((call) =>
    invocationFiles(call, cwd, depth + 1),
  )
}

function invocationFiles([tool, ...args]: string[], cwd: string, depth: number): string[] {
  if (depth > MAX_SCRIPT_DEPTH) unsupported(args.join(" "))
  if (tool === "bash") return wrapperFiles(args, cwd, depth)
  if (tool === "node") {
    if (args[0] === "--disable-warning=ExperimentalWarning") args.shift()
    if (args[0] === "--test") return testFiles(args.slice(1), cwd)
    if (args[0] === "-e" || args[0] === "-p") return inlineFiles(args[1] ?? "", args.slice(2))
    return entryFiles(args, cwd)
  }
  if (args[0] === "--no-install") args.shift()
  if (args[0] === "-e") return inlineFiles(args[1] ?? "", args.slice(2))
  if (args[0] === "test") return testFiles(args.slice(1), cwd)
  if (args[0] === "run") return runFiles(args.slice(1), cwd, depth)
  const command = args.join(" ")
  if (command === "install --frozen-lockfile --ignore-scripts") return []
  if (command === "install --frozen-lockfile" && cwd === "site")
    return lifecycle(
      cwd,
      ["preinstall", "install", "postinstall", "preprepare", "prepare", "postprepare"],
      depth,
    )
  if (command === "pm pack --destination .build/pack")
    return lifecycle(cwd, ["prepack", "prepare", "postpack"], depth)
  if (args[0] === "../waffle/node_modules/typescript/bin/tsc" && args[1] === "-p") return []
  return entryFiles(args, cwd)
}

function entryFiles([entry, ...args]: string[], cwd: string) {
  if (!entry || !SCRIPT_FILE.test(entry)) unsupported(entry ?? "missing entry")
  const path = pathFrom(cwd, entry)
  if (!tracked.has(path)) unsupported(path)
  if (path !== "packages/waffle-relay/conformance/run.ts") return [path]
  const forwarded = args.slice(args.indexOf("--") + 1)
  if (forwarded[0] !== "bun" || forwarded[1] !== "test") unsupported(args.join(" "))
  return [path].concat(testFiles(forwarded.slice(2), cwd))
}

function runFiles(args: string[], cwd: string, depth: number) {
  if (args[0] === "--cwd") {
    cwd = pathFrom(cwd, args[1] ?? "")
    args = args.slice(2)
  }
  const entry = args.shift()
  if (!entry || entry.startsWith("-")) unsupported(entry ?? "bun run")
  if (cwd === "packages/git/node_modules/bun-wasm" && entry === "prepare" && !args.length) return []
  if (cwd === "packages/waffle" && entry === "tsc" && args[0] === "-p") return []
  if (SCRIPT_FILE.test(entry)) return entryFiles([entry].concat(args), cwd)
  if (args[0] === "--") args.shift()
  return lifecycle(cwd, [`pre${entry}`, entry, `post${entry}`], depth, entry, args)
}

export function launchedFiles(
  script: string,
  cwd: string,
  {
    depth = 0,
    forwarded = [],
    source = "",
  }: { depth?: number; forwarded?: readonly string[]; source?: string } = {},
): string[] {
  cwd = pathFrom(".", cwd)
  if (
    !tracked.has(join(cwd, "package.json")) &&
    !Array.from(tracked).some((file) => file.startsWith(cwd + "/"))
  )
    unsupported(cwd)
  const calls = invocations(script, source)
  if (forwarded.length && calls.length !== 1) unsupported(script)
  return calls.flatMap((call) => invocationFiles(call.concat(forwarded), cwd, depth))
}
