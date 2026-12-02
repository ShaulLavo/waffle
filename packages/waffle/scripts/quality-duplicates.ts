import { readFileSync } from "node:fs";
import { join } from "node:path";

const fingerprintPattern = /^[0-9a-f]{16}$/;
const lineBreak = /[\r\n\u2028\u2029]/;

type JsonObject = { readonly [key: string]: unknown };

/**
 * `.jscpd-baseline.json`: jscpd's own fields plus one reason per allowed clone. The package
 * `duplicates` script runs this check before jscpd, which ignores the `reasons` field.
 */
export interface DuplicateBaseline {
  readonly version: 1;
  readonly fingerprints: Readonly<Record<string, number>>;
  readonly reasons: Readonly<Record<string, string>>;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseFingerprints(value: unknown): Record<string, number> {
  if (!isObject(value)) throw new Error("baseline.fingerprints must be an object");
  const fingerprints: Record<string, number> = {};
  for (const [fingerprint, count] of Object.entries(value)) {
    if (!fingerprintPattern.test(fingerprint))
      throw new Error(`baseline.fingerprints has malformed fingerprint: ${fingerprint}`);
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count <= 0)
      throw new Error(`baseline count for ${fingerprint} must be a positive safe integer`);
    fingerprints[fingerprint] = count;
  }
  return fingerprints;
}

function parseReasons(
  value: unknown,
  fingerprints: Readonly<Record<string, number>>,
): Record<string, string> {
  if (!isObject(value)) throw new Error("baseline.reasons must be an object");
  const reasons: Record<string, string> = {};
  for (const [fingerprint, reason] of Object.entries(value)) {
    if (!Object.hasOwn(fingerprints, fingerprint))
      throw new Error(`baseline.reasons has orphan fingerprint: ${fingerprint}`);
    if (typeof reason !== "string" || reason.length === 0 || reason !== reason.trim())
      throw new Error(`baseline reason for ${fingerprint} must be a trimmed, nonempty string`);
    if (lineBreak.test(reason))
      throw new Error(`baseline reason for ${fingerprint} must be single-line`);
    reasons[fingerprint] = reason;
  }
  for (const fingerprint of Object.keys(fingerprints)) {
    if (!Object.hasOwn(reasons, fingerprint))
      throw new Error(`baseline is missing a reason for ${fingerprint}`);
  }
  return reasons;
}

export function parseBaseline(value: unknown): DuplicateBaseline {
  if (!isObject(value)) throw new Error("baseline must be an object");
  if (value.version !== 1) throw new Error("baseline version must be 1");
  const fingerprints = parseFingerprints(value.fingerprints);
  return { version: 1, fingerprints, reasons: parseReasons(value.reasons, fingerprints) };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

if (import.meta.main) {
  const baseline = join(import.meta.dir, "..", ".jscpd-baseline.json");
  try {
    parseBaseline(JSON.parse(readFileSync(baseline, "utf8")));
  } catch (error) {
    console.error(errorMessage(error));
    process.exitCode = 1;
  }
}
