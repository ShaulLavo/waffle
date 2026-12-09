// Source-first package: emit one Node module per source, preserving shared state.
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { buildNetwork, NETWORK_ASSETS } from "./tooling/build-network";
import { packageProgramTools, programToolSources } from "./tooling/program-tools-package";

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
}

type StringLiteral = { start: number; end: number; value: string };

function decodeHexEscape(
  source: string,
  index: number,
): { value: string; length: number } | undefined {
  if (source[index] === "x") {
    const hex = source.slice(index + 1, index + 3);
    if (!/^[0-9a-fA-F]{2}$/.test(hex)) return undefined;
    return { value: String.fromCharCode(Number.parseInt(hex, 16)), length: 2 };
  }
  if (source[index] !== "u") return undefined;
  const braced = source[index + 1] === "{";
  const hex = braced
    ? source.slice(index + 2, source.indexOf("}", index + 2))
    : source.slice(index + 1, index + 5);
  if (!/^[0-9a-fA-F]+$/.test(hex)) return undefined;
  return {
    value: String.fromCodePoint(Number.parseInt(hex, 16)),
    length: braced ? hex.length + 2 : 4,
  };
}

function decodeString(source: string, start: number, quote: string): StringLiteral {
  let value = "";
  for (let index = start + 1; index < source.length; index++) {
    const character = source[index]!;
    if (character === quote) return { start, end: index + 1, value };
    if (character !== "\\") {
      value += character;
      continue;
    }
    const escaped = source[++index];
    if (escaped === undefined) break;
    const simple: Record<string, string> = {
      b: "\b",
      f: "\f",
      n: "\n",
      r: "\r",
      t: "\t",
      v: "\v",
      "0": "\0",
    };
    if (simple[escaped] !== undefined) {
      value += simple[escaped];
      continue;
    }
    const hex = decodeHexEscape(source, index);
    value += hex?.value ?? escaped;
    index += hex?.length ?? 0;
  }
  throw new SyntaxError(`Unterminated string literal at ${start}`);
}

function skipComment(code: string, index: number): number {
  if (code[index] !== "/") return index;
  if (code[index + 1] === "/") {
    const end = code.indexOf("\n", index + 2);
    return end < 0 ? code.length : end;
  }
  if (code[index + 1] === "*") {
    const end = code.indexOf("*/", index + 2);
    if (end < 0) throw new SyntaxError(`Unterminated comment at ${index}`);
    return end + 2;
  }
  return index;
}

function skipTemplate(code: string, index: number): number {
  for (let at = index + 1; at < code.length; at++) {
    if (code[at] === "\\") {
      at++;
      continue;
    }
    if (code[at] === "`") return at + 1;
  }
  throw new SyntaxError(`Unterminated template literal at ${index}`);
}

function skipRegex(code: string, index: number): number {
  for (let at = index + 1; at < code.length; at++) {
    if (code[at] === "\\") {
      at++;
      continue;
    }
    if (code[at] === "[") {
      for (at++; at < code.length && code[at] !== "]";) at += code[at] === "\\" ? 2 : 1;
      continue;
    }
    if (code[at] === "/") {
      at++;
      while (/[A-Za-z]/.test(code[at] ?? "")) at++;
      return at;
    }
    if (code[at] === "\n") return index;
  }
  return code.length;
}

function trivia(code: string, index: number): number {
  for (;;) {
    while (/\s/.test(code[index] ?? "")) index++;
    const next = skipComment(code, index);
    if (next === index) return index;
    index = next;
  }
}

function identifier(code: string, index: number): { value: string; end: number } | undefined {
  if (!/[A-Za-z_$]/.test(code[index] ?? "")) return undefined;
  let end = index + 1;
  while (/[A-Za-z0-9_$]/.test(code[end] ?? "")) end++;
  return { value: code.slice(index, end), end };
}

function nextString(code: string, index: number): StringLiteral | undefined {
  index = trivia(code, index);
  const quote = code[index];
  return quote === '"' || quote === "'" ? decodeString(code, index, quote) : undefined;
}

function fromSpecifier(code: string, at: number): StringLiteral | undefined {
  while (at < code.length && code[at] !== ";") {
    const quote = code[at];
    if (quote === '"' || quote === "'") {
      at = decodeString(code, at, quote).end;
      continue;
    }
    const commentEnd = skipComment(code, at);
    if (commentEnd !== at) {
      at = commentEnd;
      continue;
    }
    const word = identifier(code, at);
    const literal = word?.value === "from" ? nextString(code, word.end) : undefined;
    if (literal) return literal;
    at = word ? word.end : at + 1;
  }
  return undefined;
}

function importMetaUrl(code: string, at: number): boolean {
  for (const part of ["import", ".", "meta", ".", "url"]) {
    at = trivia(code, at);
    if (!code.startsWith(part, at)) return false;
    at += part.length;
  }
  at = trivia(code, at);
  if (code[at] === ",") at = trivia(code, at + 1);
  return code[at] === ")";
}

function moduleUrlSpecifier(
  code: string,
  token: { value: string; end: number },
): StringLiteral | undefined {
  if (token.value !== "new") return undefined;
  const constructor = identifier(code, trivia(code, token.end));
  if (constructor?.value !== "URL") return undefined;
  const open = trivia(code, constructor.end);
  if (code[open] !== "(") return undefined;
  const literal = nextString(code, open + 1);
  if (!literal?.value.startsWith(".") || !literal.value.endsWith(".ts")) return undefined;
  const comma = trivia(code, literal.end);
  return code[comma] === "," && importMetaUrl(code, comma + 1) ? literal : undefined;
}

function moduleSpecifier(
  code: string,
  token: { value: string; end: number },
  index: number,
): StringLiteral | undefined {
  const after = trivia(code, token.end);
  if (token.value === "import" && !code.slice(0, index).trimEnd().endsWith(".")) {
    if (code[after] === "(") return nextString(code, after + 1);
    return nextString(code, after) ?? fromSpecifier(code, after);
  }
  if (token.value === "export" && (code[after] === "{" || code[after] === "*")) {
    return fromSpecifier(code, after + 1);
  }
  return undefined;
}

/** Emit Node module paths for imports and static module URLs, leaving payload strings alone. */
export function rewriteNodeImports(code: string, source: string, root: string): string {
  const edits: StringLiteral[] = [];
  const urls: StringLiteral[] = [];
  let index = 0;
  let canStartRegex = true;
  while (index < code.length) {
    const character = code[index]!;
    if (/\s/.test(character)) {
      index++;
      continue;
    }
    const commentEnd = skipComment(code, index);
    if (commentEnd !== index) {
      index = commentEnd;
      continue;
    }
    if (character === '"' || character === "'") {
      index = decodeString(code, index, character).end;
      canStartRegex = false;
      continue;
    }
    if (character === "`") {
      index = skipTemplate(code, index);
      canStartRegex = false;
      continue;
    }
    const regexEnd = character === "/" && canStartRegex ? skipRegex(code, index) : index;
    if (regexEnd !== index) {
      index = regexEnd;
      canStartRegex = false;
      continue;
    }
    const token = identifier(code, index);
    if (token) {
      const literal = moduleSpecifier(code, token, index);
      if (literal?.value.startsWith(".")) edits.push(literal);
      const url = moduleUrlSpecifier(code, token);
      if (url) urls.push(url);
      canStartRegex = [
        "return",
        "throw",
        "case",
        "delete",
        "void",
        "typeof",
        "new",
        "in",
        "of",
        "instanceof",
        "yield",
        "await",
      ].includes(token.value);
      index = token.end;
      continue;
    }
    canStartRegex = "([{,:;!?=+*%&|^~<>-".includes(character);
    index++;
  }
  const expected = new Bun.Transpiler({ loader: "ts" })
    .scanImports(code)
    .map((entry) => entry.path)
    .filter((path) => path.startsWith("."));
  const actual = edits.map((literal) => literal.value);
  if (expected.length !== actual.length || expected.some((path, index) => path !== actual[index])) {
    throw new Error(`Bun import scanner disagrees with Waffle's syntax scanner in ${source}`);
  }
  const resolved = edits.concat(urls).map((literal) => {
    const specifier = literal.value;
    const base = resolve(dirname(source), specifier);
    if (!inside(root, base)) throw new Error(`Import outside package: ${specifier} in ${source}`);
    const candidates = /\.(?:ts|js)$/.test(base)
      ? [base.replace(/\.js$/, ".ts"), base]
      : [base + ".ts", base + ".js", join(base, "index.ts"), join(base, "index.js")];
    const target = candidates.find(existsSync);
    if (!target) throw new Error(`Cannot resolve ${specifier} in ${source}`);
    let output = relative(dirname(source), target).replace(/\.ts$/, ".js").replaceAll("\\", "/");
    if (!output.startsWith(".")) output = "./" + output;
    return { start: literal.start, end: literal.end, text: JSON.stringify(output) };
  });
  resolved.sort((a, b) => b.start - a.start);
  for (const edit of resolved) code = code.slice(0, edit.start) + edit.text + code.slice(edit.end);
  return code;
}

export async function buildNodeModules(
  root = import.meta.dir,
  prepareNetwork = buildNetwork,
  prepareProgramTools = packageProgramTools,
): Promise<void> {
  await prepareNetwork(root);
  prepareProgramTools(root);
  const outdir = join(root, "dist");
  rmSync(outdir, { recursive: true, force: true });
  const transpiler = new Bun.Transpiler({ loader: "ts", target: "browser" });
  async function emit(path: string): Promise<void> {
    if (!/\.(?:ts|js)$/.test(path) || path.endsWith(".d.ts")) return;
    const source = join(root, path);
    let code = await Bun.file(source).text();
    if (path.endsWith(".ts")) code = transpiler.transformSync(code);
    code = rewriteNodeImports(code, source, root);
    const output = join(outdir, path.replace(/\.ts$/, ".js"));
    mkdirSync(dirname(output), { recursive: true });
    await Bun.write(output, code);
  }
  async function visit(directory: string): Promise<void> {
    if (!existsSync(join(root, directory))) return;
    for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path);
      else await emit(path);
    }
  }
  async function emitFrameworkClosure(): Promise<void> {
    const pending = ["testing/page-runner/framework.ts", "testing/page-runner/framework-page.ts"];
    const emitted = new Set<string>();
    while (pending.length) {
      const path = pending.pop();
      if (path === undefined) break;
      if (emitted.has(path)) continue;
      emitted.add(path);
      await emit(path);
      const imports = transpiler
        .scanImports(await Bun.file(join(root, path)).text())
        .filter((entry) => entry.path.startsWith("."));
      for (const entry of imports) {
        const target = relative(
          root,
          resolve(dirname(join(root, path)), entry.path.replace(/\.js$/, ".ts")),
        );
        pending.push(target);
      }
    }
  }
  for (const directory of [
    "adapter",
    "core",
    "vfs",
    "proc",
    "interrupt",
    "browser",
    "group",
    "link",
    "memory",
    "thread",
    "programs",
    "preview",
    "runtime",
  ])
    await visit(directory);
  for (const file of ["index.ts", "runtime.ts", "workspaces.ts", "vite.ts", "support.ts"])
    if (existsSync(join(root, file))) await emit(file);
  for (const file of ["testing/interrupt.ts", "testing/filesystem.ts"])
    if (existsSync(join(root, file))) await emit(file);
  if (existsSync(join(root, "tooling/program"))) {
    await visit("tooling/program");
    // Derivations bind original TypeScript bytes, not transpiler output.
    for (const file of programToolSources)
      copyFileSync(join(root, "tooling/program", file), join(outdir, "tooling/program", file));
    copyFileSync(
      join(root, "tooling/program/program-transformer.json"),
      join(outdir, "tooling/program/program-transformer.json"),
    );
  }
  if (existsSync(join(root, "testing/page-runner/framework.ts"))) {
    await emitFrameworkClosure();
    await buildFrameworkBootstrap(root, outdir);
  }
  for (const asset of NETWORK_ASSETS)
    copyFileSync(join(root, "browser/net", asset), join(outdir, "browser/net", asset));
}

export async function buildFrameworkBootstrap(
  root = import.meta.dir,
  outdir = join(root, "dist"),
): Promise<void> {
  const bootstrap = await Bun.build({
    entrypoints: [join(root, "testing/page-runner/framework-bootstrap-main.ts")],
    target: "browser",
    format: "iife",
    minify: true,
  });
  if (!bootstrap.success || !bootstrap.outputs[0])
    throw new AggregateError(bootstrap.logs, "Framework bootstrap build failed");
  await Bun.write(join(outdir, "testing/page-runner/framework-bootstrap.js"), bootstrap.outputs[0]);
}

if (import.meta.main) await buildNodeModules();
