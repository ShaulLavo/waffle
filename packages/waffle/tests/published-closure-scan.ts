import { posix, resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";

// The published-closure scans, shared by its unit tests and run in timed child processes.
// A published file may only import or path-load other published files. The helpers behind
// `./testing/*` live in `testing/`; this check keeps them (and everything else that ships)
// from reaching back into `tests/` or any other directory the package leaves out.
// Importing this module reads nothing: every package listing and file read happens in a child
// run under the test file's subprocess budget, so a stalled read is stopped by its owner.
const root = resolve(import.meta.dir, "..");

type Exports = Record<string, Record<string, string>>;
/** What `bun pm pack` would publish, and the manifest's exports. Run only in a child. */
export interface PackageListing {
  published: string[];
  exports: Exports;
}

function packageListing(): PackageListing {
  const packed = Bun.spawnSync(["bun", "pm", "pack", "--dry-run", "--ignore-scripts"], {
    cwd: root,
  });
  if (packed.exitCode !== 0) throw new Error(packed.stderr.toString());
  const published = Array.from(
    packed.stdout.toString().matchAll(/^packed \S+ (.+)$/gm),
    (match) => match[1] as string,
  );
  const manifest: { exports: Exports } = JSON.parse(
    readFileSync(resolve(root, "package.json"), "utf8"),
  );
  return { published, exports: manifest.exports };
}
// `dist/` is emitted by prepare and `.build/` holds separately installed tools. Neither has to
// exist in a source checkout, so references into them are not checked here. The installed-archive
// smoke in `tooling/tarball-smoke.ts` covers the shipped `dist/` exports and bootstrap. Nothing
// here checks the `.build/` optimizer default in `program-optimize.ts`, which expects the pinned
// wasm-opt to be installed there unless `WASM_OPT` names it.
const generated = /^dist\/|(?:^|\/)\.build\//;

/** Whether a path is published, generated, or a directory that holds published files. */
export function publishedIndex(files: readonly string[]): (path: string) => boolean {
  const published = new Set(files);
  const directories = new Set<string>();
  for (const entry of published)
    for (let at = entry.indexOf("/"); at !== -1; at = entry.indexOf("/", at + 1))
      directories.add(entry.slice(0, at));
  return (path) => {
    if (generated.test(path) || published.has(path)) return true;
    return directories.has(path.endsWith("/") ? path.slice(0, -1) : path);
  };
}

// A module specifier may name the .ts source with a .js extension, because the bundler and the
// prepared dist output resolve it. A path read as data names one exact file.
function candidates(
  from: string,
  specifier: string,
  kind: "module" | "asset",
  entry: boolean,
): string[] {
  const base = posix.normalize(posix.join(posix.dirname(from), specifier));
  if (kind === "asset" && !entry) return [base];
  return [base, base.replace(/\.js$/, ".ts"), `${base}.ts`, `${base}/index.ts`];
}

const modulePatterns = [
  /\bfrom\s+["'](\.{1,2}\/[^"']+)["']/g,
  /\bimport\s*\(\s*["'](\.{1,2}\/[^"']+)["']/g,
  /\bimport\s+["'](\.{1,2}\/[^"']+)["']/g,
  /\bimport\.meta\.resolve\(\s*["'](\.{1,2}\/[^"']+)["']/g,
];
const assetPatterns = [
  // A bare "name.wasm" is relative to the importing file, like "./name.wasm".
  /\bnew\s+URL\(\s*["']((?![a-z][a-z0-9+.-]*:|\/)[^"']+)["']\s*,\s*import\.meta\.url/g,
  /\bimport\.meta\.(?:dir|dirname)\s*\+\s*["']\/([^"']+)["']/g,
  /\$\{import\.meta\.(?:dir|dirname)\}\/([^`"'$]+)/g,
];
const directoryPattern =
  /\b(?:join|resolve)\(\s*import\.meta\.(?:dir|dirname)\s*,((?:\s*["'][^"']*["']\s*,?)+)\s*\)/g;

export function referencedPaths(
  file: string,
  rawSource: string,
  available: (path: string) => boolean,
  entry = false,
): string[] {
  const source = rawSource
    .split("\n")
    .filter((line) => !/^\s*(?:\/\/|\/?\*)/.test(line))
    .join("\n");
  const found: { specifier: string; kind: "module" | "asset" }[] = [];
  for (const pattern of modulePatterns)
    for (const match of source.matchAll(pattern))
      found.push({ specifier: match[1] as string, kind: "module" });
  for (const pattern of assetPatterns)
    for (const match of source.matchAll(pattern))
      found.push({ specifier: match[1] as string, kind: "asset" });
  for (const match of source.matchAll(directoryPattern)) {
    const parts = Array.from((match[1] as string).matchAll(/["']([^"']*)["']/g), (part) => part[1]);
    found.push({ specifier: posix.join(".", ...(parts as string[])), kind: "asset" });
  }
  return found.map(({ specifier, kind }) => {
    const options = candidates(file, specifier, kind, entry);
    if (options[0] === ".") return "";
    return options.some((option) => available(option)) ? "" : options[0]!;
  });
}

function existsInPackage(path: string): boolean {
  return generated.test(path) || existsSync(resolve(root, path));
}

// Moving a file leaves string paths behind. Imports fail loudly, but a bundle entry only fails
// when a browser suite runs, so every literal entry handed to a bundler or Worker must exist.
// The bundler resolves a ".js" entry to its ".ts" source, so entries use module resolution.
// Fixture paths that tests create in scratch directories are not entries and are not checked.
// These tests write their own entry file into a scratch directory before bundling it.
const writesOwnEntry = new Set(["tests/storage-navigation-diagnostics.test.ts"]);
const entryStart = /(?:\bbrowserBundle\(|\bentrypoints:\s*\[|\bnew\s+Worker\()/g;

/** The text of a call's arguments, up to its matching close, across lines and nested calls. */
function callArguments(source: string, from: number): string {
  let depth = 1;
  let quote = "";
  for (let at = from; at < source.length; at++) {
    const char = source[at] as string;
    if (quote) {
      if (char === "\\") at++;
      else if (char === quote) quote = "";
    } else if (char === '"' || char === "'" || char === "`") quote = char;
    else if (char === "(" || char === "[") depth++;
    else if ((char === ")" || char === "]") && --depth === 0) return source.slice(from, at);
  }
  return source.slice(from);
}

// `browserBundle("tests/x.ts")` resolves a lone string argument from the package root, where the
// suites run. Other bundler calls may join their strings onto another directory or resolve them
// through a plugin, so only this form is checked.
const rootEntry = /^\s*["']([\w./-]+\.(?:ts|tsx|js|mjs))["']\s*,?\s*$/;

function staleRootEntry(entry: string): string | undefined {
  const options = [entry, entry.replace(/\.js$/, ".ts")];
  return options.some((option) => existsInPackage(posix.normalize(option))) ? undefined : entry;
}

export function staleBundleEntries(file: string, source: string): string[] {
  const missing: string[] = [];
  for (const start of source.matchAll(entryStart)) {
    const text = callArguments(source, (start.index ?? 0) + start[0].length);
    missing.push(...referencedPaths(file, text, existsInPackage, true).filter(Boolean));
    const direct = start[0].startsWith("browserBundle") ? rootEntry.exec(text)?.[1] : undefined;
    const stale = direct === undefined ? undefined : staleRootEntry(direct);
    if (stale !== undefined) missing.push(stale);
  }
  return missing;
}

type Run = () => { exitCode: number; stdout: { toString(): string } };
const listTracked: Run = () => Bun.spawnSync(["git", "ls-files", "-z", "--", "."], { cwd: root });

/** Fails closed: a failed or empty listing would otherwise let every stale path pass. */
export function trackedTypeScript(run: Run): string[] {
  const listing = run();
  if (listing.exitCode !== 0) throw new Error("git ls-files failed");
  const files = listing.stdout.toString().split("\0").filter(Boolean);
  if (!files.includes("package.json")) throw new Error("git ls-files returned no package files");
  const sources = files.filter((file) => file.endsWith(".ts") && !file.endsWith(".d.ts"));
  if (!sources.length) throw new Error("git ls-files returned no TypeScript files");
  return sources;
}

// The scanners' own sources hold planted and documented example entries, so they are not scanned.
const scannerSources = new Set([
  "tests/published-closure.test.ts",
  "tests/published-closure-scan.ts",
]);

function unpublishedReferences(published: readonly string[]): string[] {
  const isPublished = publishedIndex(published);
  const missing: string[] = [];
  for (const file of published) {
    if (!file.endsWith(".ts") || file.endsWith(".d.ts")) continue;
    const source = readFileSync(resolve(root, file), "utf8");
    for (const path of referencedPaths(file, source, isPublished))
      if (path !== "") missing.push(`${file} -> ${path}`);
  }
  return missing;
}

function staleTrackedEntries(): string[] {
  const stale: string[] = [];
  for (const file of trackedTypeScript(listTracked)) {
    if (scannerSources.has(file) || writesOwnEntry.has(file)) continue;
    for (const path of staleBundleEntries(file, readFileSync(resolve(root, file), "utf8")))
      stale.push(`${file} -> ${path}`);
  }
  return stale;
}

/** The published scan takes the parent's listing on stdin, so the package is packed once. */
async function main(mode: string | undefined): Promise<unknown> {
  if (mode === "listing") return packageListing();
  if (mode === "published") return unpublishedReferences(JSON.parse(await Bun.stdin.text()));
  if (mode === "tracked") return staleTrackedEntries();
  throw new Error(`unknown scan ${mode}`);
}

if (import.meta.main) process.stdout.write(JSON.stringify(await main(process.argv[2])));
