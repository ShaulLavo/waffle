import { readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"

// Node's strip-only TypeScript runs the shared guest-realm and host modules from source, without a
// build. Every module it reaches from such an entry must name its runtime imports by `.ts`: Node
// resolves `../control.js` beside the source, where only `control.ts` exists, and fails with
// ERR_MODULE_NOT_FOUND. Bundled code resolves either spelling, so the walk starts at Node's entries.

const packageRoot = resolve(import.meta.dir, "../..")
const transpiler = new Bun.Transpiler({ loader: "ts" })
/** A brace list of an `import` or `export ... from` declaration; specifier lists hold no braces. */
const SPECIFIER_LIST = /\b(import|export)(\s*\{)([^{}]*)(\}\s*from\b)/g
/** An inline `type` modifier at the start of one specifier in such a list. */
const INLINE_TYPE = /(^|,)(\s*)type\s+(?=[\w$])/g

/**
 * Node's type stripping erases `import type` and `export type` declarations, and blanks inline
 * `type` specifiers in place: `import { type X } from "./x.js"` becomes `import {} from "./x.js"`,
 * which still loads `./x.js`. It keeps a value import used only as a type. The transpiler's scan
 * keeps that value import but drops a declaration whose specifiers are all inline types, so the
 * inline modifiers are removed first and every such declaration counts as the load Node makes.
 */
function asNodeLoads(code: string): string {
  return code.replace(
    SPECIFIER_LIST,
    (_whole, keyword: string, open: string, list: string, close: string) =>
      keyword + open + list.replace(INLINE_TYPE, "$1$2") + close,
  )
}

/** The relative specifiers `path` imports at runtime, as Node's type stripping leaves them. */
function runtimeImports(root: string, path: string): string[] {
  const code = asNodeLoads(readFileSync(join(root, path), "utf8"))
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
