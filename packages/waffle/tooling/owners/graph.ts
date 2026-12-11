// The package's module graph: import edges resolved to package-relative files, and the files that
// production roots reach. Roots are the runtime package.json exports (excluding the `types`
// condition); Worker entries are reached through `new Worker(new URL(specifier, import.meta.url))`
// and `new SharedWorker(new URL(specifier, import.meta.url))` edges.
import { parseSync } from "oxc-parser"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, normalize } from "node:path"
import { packageRoot } from "./map.ts"

/** An oxc-parser ESTree node; walkers only need its type, span and children. */
interface AstNode {
  readonly type: string
  readonly start: number
  readonly end: number
  readonly [key: string]: unknown
}

const isAstNode = (value: unknown): value is AstNode =>
  typeof value === "object" && value !== null && typeof (value as AstNode).type === "string"

/** One import edge. `*` in `names` means the importer loads every export of `target`. */
export interface ImportEdge {
  readonly target: string
  readonly line: number
  readonly names: readonly string[]
  /** A type-only import loads no code. */
  readonly typeOnly: boolean
  /** True for `new Worker(new URL(...))` and `new SharedWorker(new URL(...))` entries. */
  readonly workerEntry: boolean
  /** An `import()`, inline `import("…").Type` or Worker entry: nothing the module loads eagerly. */
  readonly dynamic: boolean
}

/** Pure text-derived import specifier before filesystem path resolution. */
export interface RawImportSpecifier {
  readonly specifier: string
  readonly line: number
  readonly names: readonly string[]
  readonly typeOnly: boolean
  readonly workerEntry: boolean
  readonly dynamic: boolean
}

/** Top-level declaration extracted purely from one parsed module's text. */
export interface ParsedDeclaration {
  readonly name: string
  readonly line: number
}

/** Resolves a relative specifier to a package-relative `.ts` path. */
function resolveSpecifier(from: string, specifier: string, root = packageRoot): string | undefined {
  if (!specifier.startsWith(".")) return undefined
  const target = normalize(join(dirname(from), specifier)).replace(/\/$/, "")
  if (target.endsWith(".ts")) return target
  if (target.endsWith(".js")) return target.slice(0, -3) + ".ts"
  if (existsSync(join(root, `${target}.ts`))) return `${target}.ts`
  return join(target, "index.ts")
}

function lineAt(source: string, offset: number): number {
  return source.slice(0, offset).split("\n").length
}

type Parsed = ReturnType<typeof parseSync>
type ImportName = { readonly kind: string; readonly name?: string | null }

/** A named import or re-export loads that name; anything else loads the whole module. */
const loaded = (importName: ImportName) =>
  importName.kind === "Name" && importName.name ? importName.name : "*"

/** `new URL(<literal>, import.meta.url)` — used only as the entry of a Worker constructor. */
function moduleUrlSpecifier(node: unknown): AstNode | undefined {
  if (!isAstNode(node) || node.type !== "NewExpression" || !isAstNode(node.callee)) return undefined
  const [first, base] = node.arguments as unknown[]
  const ok =
    node.callee.type === "Identifier" &&
    node.callee.name === "URL" &&
    isAstNode(base) &&
    base.type === "MemberExpression" &&
    isAstNode(base.object) &&
    base.object.type === "MetaProperty" &&
    isAstNode(base.property) &&
    base.property.name === "url"
  return ok && isAstNode(first) ? first : undefined
}

const workerConstructors = new Set(["Worker", "SharedWorker"])

/** `new Worker(new URL(<literal>, import.meta.url), …)`: an actual Worker entry edge. */
function workerEntrySpecifier(node: AstNode): AstNode | undefined {
  if (node.type !== "NewExpression" || !isAstNode(node.callee)) return undefined
  if (node.callee.type !== "Identifier" || !workerConstructors.has(String(node.callee.name)))
    return undefined
  return moduleUrlSpecifier((node.arguments as unknown[])[0])
}

interface DynamicImportNode {
  readonly node: AstNode
  readonly source: unknown
  readonly workerEntry: boolean
}

/** Every `import()`, inline `import("…").Type` and `new Worker(new URL(…))` in the program. */
function dynamicImportNodes(program: unknown): DynamicImportNode[] {
  const found: DynamicImportNode[] = []
  const stack: unknown[] = [program]
  while (stack.length) {
    const value = stack.pop()
    if (Array.isArray(value)) stack.push(...value)
    if (!isAstNode(value)) continue
    if (value.type === "ImportExpression" || value.type === "TSImportType")
      found.push({ node: value, source: value.source, workerEntry: false })
    const workerSource = workerEntrySpecifier(value)
    if (workerSource) found.push({ node: value, source: workerSource, workerEntry: true })
    stack.push(...Object.values(value))
  }
  return found
}

/** The decoded specifier of a string literal or a template literal without substitutions. */
function literalValue(node: unknown): string | undefined {
  if (!isAstNode(node)) return undefined
  if (node.type === "Literal" && typeof node.value === "string") return node.value
  if (node.type !== "TemplateLiteral" || (node.expressions as unknown[]).length) return undefined
  const [quasi] = node.quasis as { value: { cooked: string | null } }[]
  return quasi?.value.cooked ?? undefined
}

/** The name `import("…").Name.Inner` takes from its module: the qualifier's leftmost part. */
function qualifierName(node: unknown): string {
  let current = node
  while (isAstNode(current) && current.type === "TSQualifiedName") current = current.left
  return isAstNode(current) && current.type === "Identifier" ? String(current.name) : "*"
}

const declarationTypes = new Set([
  "ClassDeclaration",
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
  "TSEnumDeclaration",
])

type Statement = Parsed["program"]["body"][number]

/** Top-level classes, interfaces, type aliases, enums and exported constants. */
function declaredNames(statement: Statement): { name: string; start: number }[] {
  const exported = statement.type === "ExportNamedDeclaration"
  const declaration = exported ? statement.declaration : statement
  if (!declaration) return []
  if (exported && declaration.type === "VariableDeclaration")
    return declaration.declarations.flatMap((item) =>
      item.id.type === "Identifier" ? [{ name: item.id.name, start: item.start }] : [],
    )
  if (!declarationTypes.has(declaration.type) || !("id" in declaration)) return []
  const id = declaration.id as { name?: string } | null
  return id?.name ? [{ name: id.name, start: declaration.start }] : []
}

function extractDeclarations(source: string, parsed: Parsed): ParsedDeclaration[] {
  return parsed.program.body.flatMap((statement) =>
    declaredNames(statement).map(({ name, start }) => ({ name, line: lineAt(source, start) })),
  )
}

/** Pure text-derived import specifiers; path resolution stays uncached so filesystem changes show up. */
function extractRawImports(source: string, parsed: Parsed): RawImportSpecifier[] {
  const raw: RawImportSpecifier[] = []
  const add = (
    specifier: string,
    start: number,
    names: readonly string[],
    typeOnly: boolean,
    workerEntry = false,
    dynamic = false,
  ) => {
    raw.push({ specifier, line: lineAt(source, start), names, typeOnly, workerEntry, dynamic })
  }
  for (const item of parsed.module.staticImports) {
    const names = item.entries.map((entry) => loaded(entry.importName))
    const typeOnly = item.entries.length > 0 && item.entries.every((entry) => entry.isType)
    add(item.moduleRequest.value, item.start, names.length ? names : ["*"], typeOnly)
  }
  for (const item of parsed.module.staticExports)
    for (const entry of item.entries)
      if (entry.moduleRequest)
        add(entry.moduleRequest.value, item.start, [loaded(entry.importName)], entry.isType)
  // Computed specifiers are not analyzed.
  for (const { node, source: specNode, workerEntry } of dynamicImportNodes(parsed.program)) {
    const specifier = literalValue(specNode)
    const typeOnly = node.type === "TSImportType"
    const names = typeOnly ? [qualifierName(node.qualifier)] : ["*"]
    if (specifier) add(specifier, node.start, names, typeOnly, workerEntry, true)
  }
  return raw
}

/** Resolves text-derived import specifiers fresh against the current filesystem. */
export function resolveImportEdges(
  path: string,
  rawImports: readonly RawImportSpecifier[],
  root = packageRoot,
): ImportEdge[] {
  const edges: ImportEdge[] = []
  for (const raw of rawImports) {
    const target = resolveSpecifier(path, raw.specifier, root)
    if (target?.endsWith(".ts")) {
      edges.push({
        target,
        line: raw.line,
        names: raw.names,
        typeOnly: raw.typeOnly,
        workerEntry: raw.workerEntry,
        dynamic: raw.dynamic,
      })
    }
  }
  return edges
}

const runtimeConditionSets: readonly ReadonlySet<string>[] = [
  new Set(["bun", "import", "default"]),
  new Set(["browser", "import", "default"]),
  new Set(["node", "import", "default"]),
]

/** Resolves one export entry for `active` runtime conditions, respecting key order. */
function resolveExportCondition(value: unknown, active: ReadonlySet<string>): string | undefined {
  if (typeof value === "string") return value
  if (typeof value !== "object" || value === null) return undefined
  for (const [condition, child] of Object.entries(value)) {
    if (!active.has(condition)) continue
    const hit = resolveExportCondition(child, active)
    if (hit !== undefined) return hit
  }
  return undefined
}

/** Maps a resolved package export target (source `.ts` or generated `./dist/*.js`) to its `.ts` source. */
function sourceForExportTarget(target: string): string | undefined {
  const normalized = target.replace(/^\.\//, "")
  if (normalized.endsWith(".ts")) return normalized
  if (normalized.startsWith("dist/") && normalized.endsWith(".js"))
    return `${normalized.slice(5, -3)}.ts`
  return undefined
}

/** Package-relative runtime targets of the manifest's `exports`: the production roots. */
export function packageRoots(manifestPath = join(packageRoot, "package.json")): string[] {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    readonly exports?: unknown
  }
  const roots = new Set<string>()
  const exportsField = manifest.exports
  if (typeof exportsField !== "object" || exportsField === null) return []
  for (const entry of Object.values(exportsField)) {
    for (const conditions of runtimeConditionSets) {
      const resolved = resolveExportCondition(entry, conditions)
      const source = resolved ? sourceForExportTarget(resolved) : undefined
      if (source) roots.add(source)
    }
  }
  return Array.from(roots)
}

export interface ReachableGraph {
  /** Files loaded at runtime via value imports, dynamic `import()`, or Worker constructors. */
  readonly files: Set<string>
  /** Files reached through either runtime or type-only import/re-export edges. */
  readonly allFiles: Set<string>
  /** Worker and SharedWorker entries reached via `new Worker(new URL(...))`. */
  readonly workers: string[]
}

export interface CachedParsedModule {
  readonly text: string
  readonly parsed: Parsed
  readonly rawImports: readonly RawImportSpecifier[]
  readonly declarations: readonly ParsedDeclaration[]
}

export interface ParsedContentCache {
  readonly parsed: Map<string, CachedParsedModule>
}

export function parseCached(
  path: string,
  root: string,
  contentCache?: ParsedContentCache,
): CachedParsedModule | undefined {
  const fullPath = join(root, path)
  if (!existsSync(fullPath)) {
    contentCache?.parsed.delete(fullPath)
    return undefined
  }
  const text = readFileSync(fullPath, "utf8")
  const entry = contentCache?.parsed.get(fullPath)
  if (entry?.text === text) return entry
  const parsed = parseSync(path, text)
  const next: CachedParsedModule = {
    text,
    parsed,
    rawImports: extractRawImports(text, parsed),
    declarations: extractDeclarations(text, parsed),
  }
  contentCache?.parsed.set(fullPath, next)
  return next
}

function readEdges(
  path: string,
  root: string,
  cache: Map<string, readonly ImportEdge[]>,
  contentCache?: ParsedContentCache,
): readonly ImportEdge[] | undefined {
  const cached = cache.get(path)
  if (cached) return cached
  const loaded = parseCached(path, root, contentCache)
  if (!loaded) return undefined
  const edges = resolveImportEdges(path, loaded.rawImports, root)
  cache.set(path, edges)
  return edges
}

/** Which edges a walk follows. */
type EdgeFilter = (edge: ImportEdge) => boolean
/** Every edge, type-only ones included. */
const anyEdge: EdgeFilter = () => true
/** Edges that load code: value imports, `import()` and Worker entries. */
const loadsCode: EdgeFilter = (edge) => !edge.typeOnly
/** Edges that load code before any dynamic import runs. */
const loadsEagerly: EdgeFilter = (edge) => !edge.typeOnly && !edge.dynamic

function walkReachable(
  roots: readonly string[],
  root: string,
  cache: Map<string, readonly ImportEdge[]>,
  follows: EdgeFilter,
  workers?: Set<string>,
  contentCache?: ParsedContentCache,
  importers?: Map<string, string>,
): Set<string> {
  const visited = new Set<string>()
  const pending = Array.from(roots)
  while (pending.length) {
    const path = pending.pop()!
    if (visited.has(path)) continue
    const edges = readEdges(path, root, cache, contentCache)
    if (!edges) continue
    visited.add(path)
    for (const edge of edges) {
      if (!follows(edge)) continue
      if (workers && edge.workerEntry && existsSync(join(root, edge.target)))
        workers.add(edge.target)
      if (importers && !importers.has(edge.target)) importers.set(edge.target, path)
      pending.push(edge.target)
    }
  }
  return visited
}

/** Walks the module graph from `roots`, recording runtime-loaded files, all imported files and Worker entries. */
export function reachableGraph(roots: readonly string[], root = packageRoot): ReachableGraph {
  const cache = new Map<string, readonly ImportEdge[]>()
  const workerSet = new Set<string>()
  const files = walkReachable(roots, root, cache, loadsCode, workerSet)
  const allFiles = walkReachable(roots, root, cache, anyEdge)
  return { files, allFiles, workers: Array.from(workerSet).toSorted() }
}

/** Files that code loaded from `roots` can load, following every edge that loads code. */
export function reachableFiles(
  roots: readonly string[],
  root = packageRoot,
  contentCache?: ParsedContentCache,
): Set<string> {
  return walkReachable(roots, root, new Map(), loadsCode, undefined, contentCache)
}

/**
 * Files a module graph loads before any dynamic import runs: static value imports and re-exports
 * only, as the generated entry points load them unbundled. A bundler may inline a constant and
 * drop its module; this graph keeps it. Each file maps to the file whose import first reached it,
 * and a root to `undefined`. It over-approximates: an import with any specifier not marked `type`
 * counts even when its names are used only as types, which the entry points elide; the fix is to
 * write `import type`.
 */
export function eagerFiles(
  roots: readonly string[],
  root = packageRoot,
): Map<string, string | undefined> {
  const importers = new Map<string, string>()
  const files = walkReachable(roots, root, new Map(), loadsEagerly, undefined, undefined, importers)
  return new Map(Array.from(files, (file) => [file, importers.get(file)]))
}
