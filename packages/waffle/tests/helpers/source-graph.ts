import { existsSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import ts from "typescript-api"

// Node's strip-only TypeScript runs the shared guest-realm and host modules from source, without a
// build. Every module it reaches from such an entry must name its runtime imports by `.ts`: Node
// resolves `../control.js` beside the source, where only `control.ts` exists, and fails with
// ERR_MODULE_NOT_FOUND. Bundled code resolves either spelling, so the walk starts at Node's entries.

const packageRoot = resolve(import.meta.dir, "../..")

/**
 * The relative specifiers `path` loads at runtime, as Node's type stripping leaves them. Node
 * erases `import type` and `export type` declarations whole, and blanks inline `type` specifiers in
 * place: `import { type X } from "./x.js"` becomes `import {} from "./x.js"`, which still loads
 * `./x.js`. It keeps a value import used only as a type. The TypeScript parser reads each
 * declaration as written, comments and all, where Bun's import scan would drop an import whose
 * specifiers are all inline types.
 */
function runtimeImports(root: string, path: string): string[] {
  const source = ts.createSourceFile(
    path,
    readFileSync(join(root, path), "utf8"),
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS,
  )
  const specifiers: string[] = []
  const visit = (node: ts.Node): void => {
    const specifier = runtimeSpecifier(node)
    if (specifier?.startsWith(".")) specifiers.push(specifier)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return specifiers
}

/** The module `node` loads when Node runs it: a static import or re-export, or `import("…")`. */
function runtimeSpecifier(node: ts.Node): string | undefined {
  if (ts.isImportDeclaration(node)) {
    const erased = node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
    return erased ? undefined : literalText(node.moduleSpecifier)
  }
  if (ts.isExportDeclaration(node))
    return node.isTypeOnly ? undefined : literalText(node.moduleSpecifier)
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
    return literalText(node.arguments[0])
  return undefined
}

const literalText = (node: ts.Node | undefined) =>
  node && ts.isStringLiteralLike(node) ? node.text : undefined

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
  violations.sort()
  return violations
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
  return Array.from(reached).toSorted()
}

function sourcePath(root: string, path: string): string {
  if (!path.endsWith(".js") || existsSync(join(root, path))) return path
  return `${path.slice(0, -".js".length)}.ts`
}
