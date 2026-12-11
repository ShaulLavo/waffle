// The repository as git tracks it, and how its packages and imports resolve. The CI scans read only
// tracked files, so untracked output such as node_modules, dist or a leftover checkout cannot
// change what they find.
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"

export const SCRIPT_FILE = /\.[cm]?[jt]s$/
const PACKAGE_MANIFEST = /^packages\/[^/]+\/package\.json$/

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error("Expected mapping")
  return value
}

export function text(value: unknown): string {
  return typeof value === "string" ? value : ""
}

/** The tracked files a scan reads. Probes overlay fixture files on the repository. */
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

/** Whether `directory` holds a tracked file. */
export function trackedDirectory(workspace: Workspace, directory: string): boolean {
  if (directory === ".") return true
  const prefix = `${directory}/`
  return Array.from(workspace.files).some((path) => path.startsWith(prefix))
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
    if (!PACKAGE_MANIFEST.test(path)) continue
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
