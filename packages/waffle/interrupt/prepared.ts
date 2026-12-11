// Prepared programs: Wasm bytes the build already ran through `wafflify process`, with the
// receipt the tool wrote beside them. The loader compiles them without rewriting, after checking
// the bytes and the profile against the receipt. See docs/host-abi.md#prepared-programs.
import { InterruptProfile, type InterruptRewriteProfile } from "../core/interrupt-profile.js";
import { ExecutableFormatError } from "../proc/start-failure.js";
import type { FunctionRun } from "./functions.js";

/** Revision of the tool's output this runtime loads (`wafflify::REVISION`). */
export const WAFFLIFY_REVISION = 1;

/** The fork profile a receipt names when the fork transform ran (`wafflify::abi::FORK_PROFILE`). */
export const FORK_PROFILE = "continuation";

/** The immutable global a fork-transformed module exports (`wafflify::abi::ABI_GLOBAL_EXPORT`). */
export const FORK_ABI_EXPORT = "__wafflify_abi";

/** Size and SHA-256 of a module's bytes. */
interface PreparedIdentity {
  readonly bytes: number;
  readonly sha256: string;
}

/** What `wafflify process --receipt` writes beside a prepared module. */
export interface PreparedReceipt {
  readonly revision: number;
  readonly source: PreparedIdentity;
  readonly output: PreparedIdentity;
  readonly profile: InterruptRewriteProfile;
  readonly fork: typeof FORK_PROFILE | null;
  /** Where each output function came from: the source's definitions and their rewind copies,
   * sorted by output index. */
  readonly functions: readonly FunctionRun[];
}

const SHA256_HEX = /^[a-f0-9]{64}$/;
const RECEIPT_KEYS = ["fork", "functions", "output", "profile", "revision", "source"] as const;
const IDENTITY_KEYS = ["bytes", "sha256"] as const;

function refuse(reason: string): never {
  throw new ExecutableFormatError(`Invalid prepared program receipt: ${reason}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isIndex(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 0xffff_ffff;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[], what: string) {
  const own = Object.keys(value).toSorted();
  if (own.length !== keys.length || own.some((key, index) => key !== keys[index]))
    refuse(`${what} must have exactly ${keys.join(", ")}`);
}

function identity(value: unknown, what: string): PreparedIdentity {
  if (!isRecord(value)) return refuse(`${what} must be an object`);
  exactKeys(value, IDENTITY_KEYS, what);
  const { bytes, sha256 } = value;
  if (!isIndex(bytes)) refuse(`${what}.bytes must be a byte count`);
  if (typeof sha256 !== "string" || !SHA256_HEX.test(sha256))
    refuse(`${what}.sha256 must be a lowercase SHA-256`);
  return Object.freeze({ bytes, sha256 });
}

function profile(value: unknown): InterruptRewriteProfile {
  if (value === InterruptProfile.Ordinary || value === InterruptProfile.Supervised) return value;
  return refuse(`unknown profile ${String(value)}`);
}

function functionRuns(value: unknown): readonly FunctionRun[] {
  if (!Array.isArray(value)) return refuse("functions must be an array of runs");
  let end = 0;
  return Object.freeze(
    value.map((run: unknown): FunctionRun => {
      if (!Array.isArray(run) || run.length !== 3 || !run.every(isIndex))
        refuse("each function run must be [output, source, count]");
      const [output, source, count] = run as [number, number, number];
      if (count === 0 || output < end) refuse("function runs must be nonempty and sorted");
      end = output + count;
      if (!isIndex(end) || !isIndex(source + count)) refuse("a function run is out of range");
      return Object.freeze([output, source, count] as const);
    }),
  );
}

/** Checks a receipt's shape. A receipt from another tool revision is refused, naming the
 * rebuild: processed bytes cannot be processed again. */
export function parsePreparedReceipt(value: unknown): PreparedReceipt {
  if (!isRecord(value)) return refuse("it must be an object");
  exactKeys(value, RECEIPT_KEYS, "the receipt");
  const { revision, source, output, profile: named, fork, functions } = value;
  if (revision !== WAFFLIFY_REVISION) {
    throw new ExecutableFormatError(
      `Prepared program is from wafflify revision ${String(revision)}; this runtime loads ` +
        `revision ${WAFFLIFY_REVISION}. Rebuild the program package for this runtime.`,
    );
  }
  if (fork !== null && fork !== FORK_PROFILE) refuse(`unknown fork profile ${String(fork)}`);
  return Object.freeze({
    revision: WAFFLIFY_REVISION,
    source: identity(source, "source"),
    output: identity(output, "output"),
    profile: profile(named),
    fork,
    functions: functionRuns(functions),
  });
}
