import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import { resolveBaseRef } from "./quality-duplicates.ts";

/**
 * A test file that starts a subprocess or a Worker sets a file-level timeout from
 * `tests/subprocess-caps.ts`: under Bun's bare 5 s default, a cold child start on a loaded machine
 * fails as if it hung. This sees only direct starts; a file whose Workers start inside the runtime
 * it calls is not detected.
 */
const starter =
  /\bBun\.spawn(?:Sync)?\(|\bspawn(?:Sync)?\(|\bexec(?:File(?:Sync)?|Sync)\(|\bfork\(|\bnew Worker\(|\b(?:start|run)Owned\(/;
const fileTimeout = /\bsetDefaultTimeout\(/;

const baselineFile = ".test-timeout-baseline.json";
const lineBreak = /[\r\n\u2028\u2029]/;

/** Allowlisted test files, each with the one-line reason it keeps Bun's default timeout. */
export type Allowances = Readonly<Record<string, string>>;

export function startsChildren(source: string): boolean {
  return starter.test(source);
}

/** Test files that start children without a file-level timeout and are not allowlisted. */
export function uncapped(sources: ReadonlyMap<string, string>, allowed: Allowances): string[] {
  return Array.from(sources)
    .filter(([, source]) => startsChildren(source) && !fileTimeout.test(source))
    .map(([path]) => path)
    .filter((path) => !Object.hasOwn(allowed, path));
}

/** Allowlist entries that no longer apply: the file is gone, capped, or starts nothing. */
export function stale(sources: ReadonlyMap<string, string>, allowed: Allowances): string[] {
  return Object.keys(allowed).filter((path) => {
    const source = sources.get(path);
    return source === undefined || !startsChildren(source) || fileTimeout.test(source);
  });
}

export function parseBaseline(value: unknown, label: string): Allowances {
  if (typeof value !== "object" || value === null) throw new Error(`${label} must be an object`);
  const { version, files } = value as { version?: unknown; files?: unknown };
  if (version !== 1) throw new Error(`${label} version must be 1`);
  if (typeof files !== "object" || files === null || Array.isArray(files))
    throw new Error(`${label}.files must be an object`);
  for (const [path, reason] of Object.entries(files)) {
    if (typeof reason !== "string" || !reason || reason !== reason.trim() || lineBreak.test(reason))
      throw new Error(`${label} reason for ${path} must be one trimmed, nonempty line`);
  }
  return files as Allowances;
}

/** The allowlist only shrinks: no entry may appear that its comparison base lacks. */
export function added(current: Allowances, base: Allowances): string[] {
  return Object.keys(current).filter((path) => !Object.hasOwn(base, path));
}

function baseAllowances(cwd: string, ref: string): Allowances {
  let source: string;
  try {
    source = execFileSync("git", ["show", `${ref}:./${baselineFile}`], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    // The commit that introduces the allowlist compares with an empty one.
    return {};
  }
  return parseBaseline(JSON.parse(source), `${baselineFile} at ${ref}`);
}

function testSources(cwd: string): Map<string, string> {
  const glob = new Glob("tests/**/*.test.ts");
  return new Map(
    Array.from(glob.scanSync({ cwd, onlyFiles: true }), (path) => [
      path,
      readFileSync(join(cwd, path), "utf8"),
    ]),
  );
}

export function check(cwd: string, env: NodeJS.ProcessEnv): string[] {
  const allowed = parseBaseline(
    JSON.parse(readFileSync(join(cwd, baselineFile), "utf8")),
    baselineFile,
  );
  const sources = testSources(cwd);
  return uncapped(sources, allowed)
    .map(
      (path) => `${path} starts children without setDefaultTimeout from tests/subprocess-caps.ts`,
    )
    .concat(stale(sources, allowed).map((path) => `${baselineFile} lists ${path}; remove it`))
    .concat(
      added(allowed, baseAllowances(cwd, resolveBaseRef(cwd, env))).map(
        (path) => `${baselineFile} adds ${path}; the allowlist only shrinks`,
      ),
    );
}

if (import.meta.main) {
  const findings = check(join(import.meta.dir, ".."), process.env);
  for (const finding of findings) console.error(finding);
  if (findings.length) process.exitCode = 1;
}
