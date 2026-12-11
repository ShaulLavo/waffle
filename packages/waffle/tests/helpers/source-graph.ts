import { existsSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"

// Node's strip-only TypeScript runs the shared guest-realm and host modules from source, without a
// build. Every module it reaches from such an entry must name its runtime imports by `.ts`: Node
// resolves `../control.js` beside the source, where only `control.ts` exists, and fails with
// ERR_MODULE_NOT_FOUND. Bundled code resolves either spelling, so the walk starts at Node's entries.

const packageRoot = resolve(import.meta.dir, "../..")
// Node's type stripping erases only `import type` and inline `type` specifiers; it keeps a value
// import used only as a type. The transpiler's import scan keeps the same imports.
const transpiler = new Bun.Transpiler({ loader: "ts" })

/** The relative specifiers `path` imports at runtime, as Node's type stripping leaves them. */
function runtimeImports(root: string, path: string): string[] {
  const code = readFileSync(join(root, path), "utf8")
  return transpiler
    .scanImports(code)
    .map((entry) => entry.path)
    .filter((specifier) => specifier.startsWith("."))
}

const packagePath = (root: string, from: string, specifier: string) =>
  relative(root, resolve(dirname(join(root, from)), specifier))

/**
 * Each runtime import, in a module Node loads from `entries` (package paths), that does not name a
 * `.ts` file itself, as `"<module> imports <specifier>"`.
 */
export function sourceGraphViolations(entries: readonly string[], root = packageRoot): string[] {
  const reached = new Set(entries)
  const pending = Array.from(entries)
  const violations: string[] = []
  while (pending.length > 0) {
    const module = pending.pop()!
    for (const specifier of runtimeImports(root, module)) {
      if (!specifier.endsWith(".ts")) {
        violations.push(`${module} imports ${specifier}`)
        continue
      }
      const target = packagePath(root, module, specifier)
      if (reached.has(target)) continue
      reached.add(target)
      pending.push(target)
    }
  }
  return violations.sort()
}

/**
 * Package paths of `entries` and every module they reach through relative runtime imports,
 * sorted. The walk does not enter `stubs`, which a caller provides itself. A `.js` specifier
 * reaches its `.ts` source.
 */
export function sourceClosure(
  entries: readonly string[],
  stubs: readonly string[] = [],
  root = packageRoot,
): string[] {
  const reached = new Set(entries)
  const pending = Array.from(entries)
  while (pending.length > 0) {
    const module = pending.pop()!
    for (const specifier of runtimeImports(root, module)) {
      const target = sourcePath(root, packagePath(root, module, specifier))
      if (reached.has(target) || stubs.includes(target)) continue
      reached.add(target)
      pending.push(target)
    }
  }
  return Array.from(reached).sort()
}

function sourcePath(root: string, path: string): string {
  if (!path.endsWith(".js") || existsSync(join(root, path))) return path
  return `${path.slice(0, -".js".length)}.ts`
}
