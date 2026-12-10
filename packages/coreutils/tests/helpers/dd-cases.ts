import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  checkNativeRecording,
  fileSha256,
  pinnedRustToolchain,
  type NativeRecording,
  type OracleCase,
} from "../../../../tools/native-program-oracle.ts";
import { utilitiesRevision } from "../../scripts/prepare-utilities-source.ts";

/**
 * The dd gate: uutils dd must write the bytes native dd, built from the same patched source,
 * writes. Each run starts dd's progress thread and, unless it copies nothing, its alarm thread.
 * Progress text depends on timers and is never compared; the final record counts are.
 */

const packageRoot = resolve(import.meta.dirname, "../..");
export const ddRecordingPath = resolve(packageRoot, "fixtures/dd.json");
const utilitiesCrate = resolve(packageRoot, "crates/utilities");
const MEBIBYTE = 1024 * 1024;
const BINARY_BYTES = 3 * MEBIBYTE;
const TEXT_LINES = 12_000;
const LINE_WIDTH_SPAN = 150;

export const DdInput = { Binary: "binary.bin", Text: "text.txt" } as const;
export type DdInput = (typeof DdInput)[keyof typeof DdInput];
/** The file a case with a file destination writes, relative to the working directory. */
export const ddOutput = "out";

export const DdDestination = { File: "file", Stdout: "stdout" } as const;
export type DdDestination = (typeof DdDestination)[keyof typeof DdDestination];

export interface DdCase extends OracleCase {
  readonly input: DdInput;
  /** Reads the input from a stdin pipe instead of naming it with `if=`. */
  readonly piped: boolean;
  /** Writes `of=out`, or standard output when no `of=` is given. */
  readonly destination: DdDestination;
  /** dd's own threads: the progress reporter, and the alarm unless nothing is copied. */
  readonly threads: number;
}

/** xorshift32, so both recordings and tests derive the same bytes. */
function binaryInput(): Uint8Array {
  const bytes = new Uint8Array(BINARY_BYTES);
  let state = 0x9e3779b9;
  for (let index = 0; index < bytes.length; index++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    bytes[index] = state & 0xff;
  }
  return bytes;
}

function textInput(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz ";
  const line = (row: number) =>
    Array.from(
      { length: (row * 37) % LINE_WIDTH_SPAN },
      (_, column) => alphabet[(row + column * 7) % alphabet.length],
    ).join("");
  return Array.from({ length: TEXT_LINES }, (_, row) => line(row) + "\n").join("");
}

export function ddInputs(): Record<DdInput, Uint8Array | string> {
  return { [DdInput.Binary]: binaryInput(), [DdInput.Text]: textInput() };
}

const fileCase = (name: string, input: DdInput, args: string[], threads = 2): DdCase => ({
  name,
  input,
  piped: false,
  destination: DdDestination.File,
  threads,
  args: [`if=${input}`, `of=${ddOutput}`].concat(args),
});

export const ddCases: readonly DdCase[] = [
  fileCase("block copy", DdInput.Binary, ["bs=64K", "status=progress"]),
  fileCase("records with conversions", DdInput.Text, [
    "ibs=1000",
    "obs=4096",
    "skip=3",
    "count=500",
    "conv=swab,ucase",
    "status=progress",
  ]),
  fileCase("fixed records", DdInput.Text, ["cbs=80", "conv=block"]),
  fileCase("variable records", DdInput.Text, ["cbs=64", "conv=unblock"]),
  fileCase("seek into a new file", DdInput.Binary, ["bs=512", "seek=7", "count=100"]),
  fileCase("nothing copied", DdInput.Binary, ["count=0"], 1),
  {
    name: "standard output",
    input: DdInput.Text,
    piped: false,
    destination: DdDestination.Stdout,
    threads: 2,
    args: [`if=${DdInput.Text}`, "bs=8K", "conv=lcase"],
  },
  {
    name: "piped input",
    input: DdInput.Text,
    piped: true,
    destination: DdDestination.File,
    threads: 2,
    args: [`of=${ddOutput}`, "bs=4096", "iflag=fullblock", "status=progress"],
  },
];

export interface DdObservation {
  readonly status: number;
  readonly outputBytes: number;
  readonly outputSha256: string;
  /** The final `records in`, `records out` and `truncated records` lines. */
  readonly summary: readonly string[];
}

const SUMMARY = /^\d+\+\d+ records (?:in|out)$|^\d+ truncated records?$/;

/** Final counts from dd's stderr, without the timer-driven progress and throughput lines. */
export const ddSummary = (stderr: string) =>
  stderr.split(/[\r\n]/).filter((line) => SUMMARY.test(line));

export function ddIdentity() {
  return {
    upstream: utilitiesRevision,
    patchSha256: fileSha256(resolve(utilitiesCrate, "patches/wasi-utilities.patch")),
    cargoLockSha256: fileSha256(resolve(utilitiesCrate, "Cargo.lock")),
    toolchain: pinnedRustToolchain(),
  };
}

export type DdRecording = NativeRecording<ReturnType<typeof ddIdentity>, DdObservation, DdCase>;

const savedRecording = () => JSON.parse(readFileSync(ddRecordingPath, "utf8")) as DdRecording;

export function ddRecording(saved = savedRecording()): DdRecording {
  return checkNativeRecording(saved, ddIdentity(), ddCases);
}
