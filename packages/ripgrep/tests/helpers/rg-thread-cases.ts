import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  checkNativeRecording,
  fileSha256,
  pinnedRustToolchain,
  type NativeRecording,
  type OracleCase,
} from "../../../../tools/native-program-oracle.ts";

/**
 * The parallel-search gate: `rg --threads 4` over a generated tree must print the same set of
 * lines as native ripgrep built from the same patched source. Parallel output order is not
 * defined, so observations are sorted lines.
 */

const packageRoot = resolve(import.meta.dirname, "../..");
export const rgThreadRecordingPath = resolve(packageRoot, "tests/fixtures/rg-threads.json");
const recipe = JSON.parse(readFileSync(resolve(packageRoot, "build-recipe.json"), "utf8")) as {
  readonly revision: string;
  readonly patch: string;
};

export const searchThreads = 4;
const DIRECTORIES = 12;
const FILES_PER_DIRECTORY = 10;
const LINES_PER_FILE = 24;
const parallel = ["--threads", String(searchThreads)];
const lines = ["--no-heading", "--color", "never", "-n"];
const extensions = ["txt", "rs", "md", "log"] as const;

function line(directory: number, file: number, row: number): string {
  const seed = directory * 7919 + file * 104_729 + row * 31;
  const words = [`token${seed % 13}`, `row${row}`];
  if (seed % 17 === 0) words.push("needle");
  if (seed % 23 === 0) words.push("NEEDLE");
  if (seed % 29 === 0) words.push("fn handler()");
  if (row % 11 === 0) words.push("begin");
  if (row % 11 === 1) words.push("end");
  return words.join(" ");
}

function fileText(directory: number, file: number): string {
  return Array.from({ length: LINES_PER_FILE }, (_, row) => line(directory, file, row)).join("\n");
}

function treeFile(directory: number, file: number): [string, string] {
  const extension = extensions[(directory + file) % extensions.length];
  const name = `d${String(directory).padStart(2, "0")}/f${String(file).padStart(2, "0")}`;
  return [`${name}.${extension}`, fileText(directory, file) + "\n"];
}

/** Relative path to content; `.ignore` hides logs and `.hidden` holds dotfiles. */
export function rgThreadTree(): Record<string, string> {
  const files = Array.from({ length: DIRECTORIES }, (_, directory) =>
    Array.from({ length: FILES_PER_DIRECTORY }, (_, file) => treeFile(directory, file)),
  ).flat();
  const extras: [string, string][] = [
    [".ignore", "*.log\n"],
    [".hidden/notes.txt", "needle hidden\n"],
    ["d00/.dotfile", "needle dot\n"],
  ];
  return Object.fromEntries(files.concat(extras));
}

/** Names the tree explicitly: with no path, ripgrep searches a piped stdin instead. */
const search = (...args: string[]) => parallel.concat(args, ["."]);

export const rgThreadCases: readonly OracleCase[] = [
  { name: "literal lines", args: search(...lines, "needle") },
  { name: "counts per file", args: search("-c", "token3") },
  { name: "file list", args: search("--files") },
  { name: "files with case-insensitive matches", args: search("-l", "-i", "needle") },
  { name: "glob filter", args: search(...lines, "-g", "*.rs", "fn handler") },
  { name: "hidden and ignored files", args: search(...lines, "-uu", "needle") },
  { name: "multiline counts", args: search("-c", "-U", "begin[^\\n]*\\n[^\\n]*end") },
  { name: "no match", args: search("absent-pattern") },
];

/**
 * Threads one case spawns: the parallel walker's `searchThreads`, plus the printer thread that
 * `--files` adds (`files_parallel` in `crates/core/main.rs`).
 */
export const spawnedThreads = (args: readonly string[]) =>
  searchThreads + (args.includes("--files") ? 1 : 0);

export interface RgThreadObservation {
  readonly status: number;
  readonly sortedLines: readonly string[];
  readonly stderr: string;
}

export function rgThreadIdentity() {
  return {
    upstream: recipe.revision,
    patchSha256: fileSha256(resolve(packageRoot, recipe.patch)),
    toolchain: pinnedRustToolchain(),
  };
}

export type RgThreadRecording = NativeRecording<
  ReturnType<typeof rgThreadIdentity>,
  RgThreadObservation
>;

export const sortedLines = (output: string) =>
  output
    .split("\n")
    .filter((entry) => entry.length > 0)
    .sort();

const savedRecording = () =>
  JSON.parse(readFileSync(rgThreadRecordingPath, "utf8")) as RgThreadRecording;

export function rgThreadRecording(saved = savedRecording()): RgThreadRecording {
  return checkNativeRecording(saved, rgThreadIdentity(), rgThreadCases);
}
