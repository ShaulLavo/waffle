import { existsSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { API, type Checker, type Project, type Type } from "typescript/unstable/async";
import * as ast from "typescript/unstable/ast";

/** Same-realm guest code can replace builtins after Worker initialization. */
export interface AuthorityFinding {
  file: string;
  line: number;
  scope: string;
  rule: "mutable-builtin" | "mutable-getter" | "private-iteration" | "species";
  expression: string;
}

// These implementations run in the trusted page/service realm, never in the
// guest Worker. Barrels may re-export them; that does not make their methods
// guest-reachable. New modules are NOT implicitly excluded.
export const trustedModules: Readonly<Record<string, string>> = {
  "proc/intrinsics.ts": "Initialization-time native captures; review changes to this trust root manually.",
  "proc/supervisor.ts": "Page-owned supervisor, not imported by the guest bootstrap.",
  "proc/table.ts": "Page-owned process table, not imported by the guest bootstrap.",
  "proc/registry.ts": "Page-owned process registry, not imported by the guest bootstrap.",
  "proc/worker-broker.ts": "Page-owned message broker, not imported by the guest bootstrap.",
  "fs/service.ts": "Filesystem service runs in its dedicated trusted Worker, not the guest realm.",
  "fs/backend.ts": "Backend used by the dedicated filesystem service.",
  "fs/persistent.ts": "Persistence backend used by the dedicated filesystem service.",
  "fs/indexeddb.ts": "Storage backend used by the dedicated filesystem service.",
  "fs/opfs.ts": "Storage backend used by the dedicated filesystem service.",
  "fs/storage.ts": "Storage interface for the dedicated filesystem service.",
  "core/memory-views.js": "Guest-owned WebAssembly memory view helpers; no private runtime buffers.",
};

interface PayloadException {
  file: string;
  scope: string;
  rule: AuthorityFinding["rule"];
  expression: string;
  reason: string;
}

// Exact expression + owning function, never a whole-file escape hatch. Changes
// here require a payload provenance explanation in docs/private-authority.md.
export const payloadExceptions: readonly PayloadException[] = [];

const roots = ["browser/worker.ts", "proc/worker-client.ts", "proc/worker-pipes.ts"];
const views = new Set(["Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array", "Uint32Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array", "DataView"]);
const containers = new Set(["Array", "ReadonlyArray", "Map", "ReadonlyMap", "Set", "ReadonlySet", "WeakMap", "WeakSet"]);
const authority = new Set([
  "SharedArrayBuffer", "TaggedCells", "OutcomeCell", "ControlCells", "OutcomeWord",
  "Descriptor", "DescriptorTable", "Resource", "Stream", "OpenDescription", "OpenFileDescription",
  "WorkerProcessTransport", "WorkerProcessClient", "WorkerProcessMessage", "WorkerDescriptorCodec",
  "WorkerAccessRequest", "PipeEndpoint", "PipeController", "PipePublicationRegistry", "Ring",
  "PipeEndpointHandle", "PipePublicationRegistryHandle", "FilesystemConnection", "FilesystemIdentity",
  "FilesystemReservation", "FilesystemCompletion", "FilesystemClient", "FilesystemSection", "SharedFilesystemState",
]);
const nativeOwners = new Set(["ObjectConstructor", "Reflect", "Atomics", "ArrayConstructor", "ArrayBufferConstructor", "SharedArrayBufferConstructor", "ProxyConstructor", "Function", "CallableFunction", "NewableFunction"]);
const getters = new Set(["buffer", "byteLength", "byteOffset", "length", "size", "maxByteLength", "growable"]);

function scopeOf(node: ast.Node): string {
  const names: string[] = [];
  for (let parent: ast.Node | undefined = node; parent; parent = parent.parent) {
    if (ast.isFunctionDeclaration(parent) || ast.isMethodDeclaration(parent) || ast.isClassDeclaration(parent) || ast.isGetAccessorDeclaration(parent) || ast.isSetAccessorDeclaration(parent)) {
      if (parent.name) names.unshift(parent.name.getText());
    } else if (ast.isVariableDeclaration(parent) && parent.initializer && (ast.isArrowFunction(parent.initializer) || ast.isFunctionExpression(parent.initializer))) {
      names.unshift(parent.name.getText());
    }
  }
  return names.join(".") || "<module>";
}

function member(node: ast.Node): { receiver: ast.Expression; name: string } | undefined {
  if (ast.isPropertyAccessExpression(node)) return { receiver: node.expression, name: node.name.text };
  if (ast.isElementAccessExpression(node) && node.argumentExpression) {
    const key = node.argumentExpression;
    if (ast.isStringLiteral(key)) return { receiver: node.expression, name: key.text };
    if (key.getText() === "Symbol.species" || key.getText() === "Symbol.iterator") return { receiver: node.expression, name: key.getText() };
  }
  return undefined;
}

function runtimeImports(file: ast.SourceFile): string[] {
  const imports: string[] = [];
  function visit(node: ast.Node): void {
    if (ast.isImportDeclaration(node) && !node.importClause?.isTypeOnly && ast.isStringLiteral(node.moduleSpecifier)) {
      const bindings = node.importClause?.namedBindings;
      if (!bindings || !ast.isNamedImports(bindings) || bindings.elements.some((binding) => !binding.isTypeOnly)) imports.push(node.moduleSpecifier.text);
    } else if (ast.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier && ast.isStringLiteral(node.moduleSpecifier)) {
      imports.push(node.moduleSpecifier.text);
    } else if (ast.isCallExpression(node) && node.expression.kind === ast.SyntaxKind.ImportKeyword && node.arguments[0] && ast.isStringLiteral(node.arguments[0])) {
      imports.push(node.arguments[0].text);
    }
    node.forEachChild(visit);
  }
  visit(file);
  return imports;
}

async function authorityClassifier(checker: Checker) {
  const memo = new Map<number, boolean>();
  async function privateType(type: Type | undefined, seen = new Set<number>()): Promise<boolean> {
    if (!type || seen.has(type.id)) return false;
    const known = memo.get(type.id);
    if (known !== undefined) return known;
    seen.add(type.id);
    const name = (await type.getSymbol())?.name;
    const alias = (await type.getAliasSymbol())?.name;
    let result = authority.has(name ?? "") || authority.has(alias ?? "") || views.has(name ?? "");
    if (!result && (type.isUnionType() || type.isIntersectionType())) {
      for (const part of await type.getTypes()) if (await privateType(part, new Set(seen))) { result = true; break; }
    }
    if (!result && type.isTypeReference()) {
      for (const argument of await checker.getTypeArguments(type)) if (await privateType(argument, new Set(seen))) { result = true; break; }
    }
    if (!result) {
      for (const argument of await type.getAliasTypeArguments()) if (await privateType(argument, new Set(seen))) { result = true; break; }
    }
    // Closures may retain authority even when their signature is () => void.
    // Only collection elements and direct function.call/apply/bind uses consult
    // this marker; ordinary host Stream method invocation remains legal.
    if (!result && containers.has(name ?? "")) {
      const text = await checker.typeToString(type);
      result = text.includes("=>");
    }
    memo.set(type.id, result);
    return result;
  }
  return privateType;
}

export async function scanAuthorityProject(root: string, extraFiles: readonly string[] = []): Promise<AuthorityFinding[]> {
  const api = new API({ cwd: root });
  try {
    const snapshot = await api.updateSnapshot({ openProjects: [resolve(root, "tsconfig.json")], openFiles: Array.from(extraFiles, (file) => resolve(root, file)) });
    try {
      const project = snapshot.getProject(resolve(root, "tsconfig.json"));
      if (!project) throw new Error("private-authority checker could not load tsconfig.json");
      const files = new Map<string, { project: Project; file: ast.SourceFile }>();
      const pending = Array.from(roots, (file) => resolve(root, file));
      while (pending.length) {
        const path = pending.pop()!;
        if (files.has(path) || trustedModules[relative(root, path)]) continue;
        const file = await project.program.getSourceFile(path);
        if (!file) throw new Error(`private-authority checker cannot inspect ${path}`);
        files.set(path, { project, file });
        for (const specifier of runtimeImports(file)) {
          if (!specifier.startsWith(".")) continue;
          const original = resolve(dirname(path), specifier);
          let dependency = original.replace(/\.js$/, ".ts");
          if (!existsSync(dependency)) dependency = existsSync(original) ? original : resolve(dependency, "index.ts");
          pending.push(dependency);
        }
      }
      for (const extra of extraFiles) {
        const path = resolve(root, extra);
        const owner = await snapshot.getDefaultProjectForFile(path);
        const file = await owner?.program.getSourceFile(path);
        if (!owner || !file) throw new Error(`private-authority checker cannot inspect fixture ${path}`);
        files.set(path, { project: owner, file });
      }
      const findings: AuthorityFinding[] = [];
      for (const { project: owner, file } of files.values()) {
        findings.push(...await scanSource(owner.checker, file, relative(root, file.fileName)));
      }
      return findings;
    } finally { await snapshot.dispose(); }
  } finally { await api.close(); }
}

async function scanSource(checker: Checker, file: ast.SourceFile, path: string): Promise<AuthorityFinding[]> {
  const privateType = await authorityClassifier(checker);
  const nodes: ast.Node[] = [];
  const expressions: ast.Node[] = [];
  function visit(node: ast.Node): void {
    if (ast.isCallExpression(node) || ast.isNewExpression(node) || member(node) || ast.isForOfStatement(node) || ast.isSpreadElement(node) || ast.isSpreadAssignment(node)) nodes.push(node);
    if (ast.isExpression(node)) expressions.push(node);
    node.forEachChild(visit);
  }
  visit(file);
  // One RPC per file rather than one request per AST node.
  const types = await checker.getTypeAtLocation(expressions);
  const typeAt = new Map(expressions.map((node, index) => [node, types[index]]));
  async function isPrivate(node: ast.Node): Promise<boolean> { return privateType(typeAt.get(node)); }
  async function nameOf(node: ast.Node): Promise<string> { return (await typeAt.get(node)?.getSymbol())?.name ?? ""; }
  const findings: AuthorityFinding[] = [];
  function report(node: ast.Node, rule: AuthorityFinding["rule"]): void {
    const finding: AuthorityFinding = { file: path, line: file.text.slice(0, node.getStart()).split("\n").length, scope: scopeOf(node), rule, expression: node.getText() };
    if (!payloadExceptions.some((entry) => entry.file === path && entry.scope === finding.scope && entry.rule === rule && entry.expression === finding.expression)) findings.push(finding);
  }
  for (const node of nodes) {
    if (ast.isForOfStatement(node) || ast.isSpreadElement(node) || ast.isSpreadAssignment(node)) {
      if (await isPrivate(node.expression)) report(node, "private-iteration");
      continue;
    }
    const access = member(node);
    if (access && await isPrivate(access.receiver)) {
      if (access.name === "constructor" || access.name === "Symbol.species" || access.name === "Symbol.iterator") report(node, "species");
      else if (getters.has(access.name)) {
        const name = await nameOf(access.receiver);
        if (views.has(name) || containers.has(name) || name === "SharedArrayBuffer") report(node, "mutable-getter");
      }
    }
    if (!ast.isCallExpression(node) && !ast.isNewExpression(node)) continue;
    const callee = member(node.expression);
    let privateArgument = false;
    for (const argument of node.arguments ?? []) if (await isPrivate(argument)) { privateArgument = true; break; }
    if (callee) {
      const receiverName = await nameOf(callee.receiver);
      const nativeReceiver = views.has(receiverName) || containers.has(receiverName) || receiverName === "SharedArrayBuffer";
      if ((nativeReceiver && (await isPrivate(callee.receiver) || privateArgument)) || (nativeOwners.has(receiverName) && privateArgument) || ((callee.name === "call" || callee.name === "apply" || callee.name === "bind") && privateArgument)) report(node, "mutable-builtin");
    } else if (ast.isNewExpression(node)) {
      // Captured constructor aliases end in Constructor and are module exports,
      // not ambient globals. A new live Map can expose private entries later.
      const text = node.expression.getText();
      const resultName = await nameOf(node);
      if ((views.has(text) || text === "DataView" || text === "SharedArrayBuffer" || text === "Proxy" || containers.has(text)) && (privateArgument || await isPrivate(node) || authority.has(resultName))) report(node, "mutable-builtin");
    }
  }
  return findings;
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  const findings = await scanAuthorityProject(root);
  for (const finding of findings) console.error(`${finding.file}:${finding.line} ${finding.rule} [${finding.scope}] ${finding.expression.replace(/\s+/g, " ").slice(0, 220)}`);
  console.log(`${findings.length} private-authority boundary findings`);
  if (findings.length) process.exitCode = 1;
}
