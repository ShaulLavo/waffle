import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const baselineFile = ".jscpd-baseline.json";
const fingerprintPattern = /^[0-9a-f]{16}$/;
const lineBreak = /[\r\n\u2028\u2029]/;

type JsonObject = { readonly [key: string]: unknown };
/** Allowed occurrences per jscpd clone fingerprint. */
export type Allowances = Readonly<Record<string, number>>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseFingerprints(value: unknown, label: string): Record<string, number> {
  if (!isObject(value)) throw new Error(`${label} must be an object`);
  if (value.version !== 1) throw new Error(`${label} version must be 1`);
  if (!isObject(value.fingerprints)) throw new Error(`${label}.fingerprints must be an object`);
  const fingerprints: Record<string, number> = {};
  for (const [fingerprint, count] of Object.entries(value.fingerprints)) {
    if (!fingerprintPattern.test(fingerprint))
      throw new Error(`${label}.fingerprints has malformed fingerprint: ${fingerprint}`);
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count <= 0)
      throw new Error(`${label} count for ${fingerprint} must be a positive safe integer`);
    fingerprints[fingerprint] = count;
  }
  return fingerprints;
}

function checkReasons(value: unknown, fingerprints: Allowances): void {
  if (!isObject(value)) throw new Error("baseline.reasons must be an object");
  for (const [fingerprint, reason] of Object.entries(value)) {
    if (!Object.hasOwn(fingerprints, fingerprint))
      throw new Error(`baseline.reasons has orphan fingerprint: ${fingerprint}`);
    if (typeof reason !== "string" || reason.length === 0 || reason !== reason.trim())
      throw new Error(`baseline reason for ${fingerprint} must be a trimmed, nonempty string`);
    if (lineBreak.test(reason))
      throw new Error(`baseline reason for ${fingerprint} must be single-line`);
  }
  for (const fingerprint of Object.keys(fingerprints)) {
    if (!Object.hasOwn(value, fingerprint))
      throw new Error(`baseline is missing a reason for ${fingerprint}`);
  }
}

/**
 * The checked-in `.jscpd-baseline.json`: jscpd's own fields plus one reason per allowed clone.
 * jscpd ignores `reasons`, so the package `duplicates` script runs this check before jscpd.
 */
export function parseBaseline(value: unknown): Allowances {
  const fingerprints = parseFingerprints(value, "baseline");
  checkReasons(isObject(value) ? value.reasons : undefined, fingerprints);
  return fingerprints;
}

/** The comparison side reads only version and counts, so a base without reasons still compares. */
export function parseComparisonBaseline(value: unknown, label: string): Allowances {
  return parseFingerprints(value, label);
}

/** Baselines only shrink: no fingerprint may appear, and no count may rise, relative to the base. */
export function compareAllowances(current: Allowances, base: Allowances): void {
  for (const [fingerprint, count] of Object.entries(current)) {
    const baseCount = base[fingerprint];
    if (baseCount === undefined)
      throw new Error(`duplicate baseline adds allowance ${fingerprint}`);
    if (count > baseCount)
      throw new Error(
        `duplicate baseline increases allowance ${fingerprint}: ${baseCount} -> ${count}`,
      );
  }
}

function git(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv): string {
  const childEnv =
    env.PATH === undefined && process.env.PATH ? { ...env, PATH: process.env.PATH } : env;
  return execFileSync("git", args, {
    cwd,
    env: childEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/**
 * Pull requests compare with the base branch tip that CI fetches before quality runs. Other CI
 * runs check an already-pushed commit, which has no base to shrink from, so they compare with
 * HEAD. Local runs compare with the merge base with origin/main.
 */
export function resolveBaseRef(cwd: string, env: NodeJS.ProcessEnv): string {
  if (env.GITHUB_BASE_REF) return `origin/${env.GITHUB_BASE_REF}`;
  if (env.GITHUB_ACTIONS === "true") return "HEAD";
  try {
    return git(cwd, ["merge-base", "HEAD", "origin/main"], env);
  } catch {
    throw new Error("Unable to resolve the duplicate baseline merge base with origin/main");
  }
}

function readBaseAllowances(cwd: string, ref: string, env: NodeJS.ProcessEnv): Allowances {
  let source: string;
  try {
    source = git(cwd, ["show", `${ref}:./${baselineFile}`], env);
  } catch {
    throw new Error(`Unable to read ${baselineFile} from comparison base ${ref}`);
  }
  return parseComparisonBaseline(JSON.parse(source), `comparison baseline at ${ref}`);
}

/** Validates the package baseline in `cwd` and checks it against its comparison base. */
export function checkBaseline(cwd: string, env: NodeJS.ProcessEnv): void {
  const current = parseBaseline(JSON.parse(readFileSync(join(cwd, baselineFile), "utf8")));
  compareAllowances(current, readBaseAllowances(cwd, resolveBaseRef(cwd, env), env));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

if (import.meta.main) {
  try {
    checkBaseline(join(import.meta.dir, ".."), process.env);
  } catch (error) {
    console.error(errorMessage(error));
    process.exitCode = 1;
  }
}
