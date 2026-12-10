import { readFileSync } from "node:fs";
import { join } from "node:path";

// The opens staged-open-matrix.c makes, in the order it prints them. Built natively it prints
// Linux's answers, staged-open-matrix.expected; path_open and spawn open actions must match them.
// Each row starts from the same tree: a harness removes the file an O_CREAT through `dangling`
// makes after every row.

const NAMES = ["dirlink", "filelink", "dangling", "/dev/fd/3", "/dev/fd/4", "/proc/self/fd/3"];

/** The flag sets, named as the C program prints them. */
export const MatrixSet = {
  RDONLY: "RDONLY",
  DIRECTORY: "DIRECTORY",
  WRONLY: "WRONLY",
  WR_CREAT: "WR|CREAT",
  WR_CREAT_EXCL: "WR|CREAT|EXCL",
  WR_TRUNC: "WR|TRUNC",
  RDONLY_TRUNC: "RDONLY|TRUNC",
  CREAT_DIRECTORY: "CREAT|DIRECTORY",
} as const;
export type MatrixSet = (typeof MatrixSet)[keyof typeof MatrixSet];

export interface MatrixRow {
  readonly follow: boolean;
  readonly path: string;
  readonly set: MatrixSet;
}

/** Every open, the O_NOFOLLOW ones first, each name bare and then with a trailing slash. */
export function matrixRows(): MatrixRow[] {
  const rows: MatrixRow[] = [];
  const paths = NAMES.flatMap((name) => [name, `${name}/`]);
  for (const follow of [false, true]) {
    for (const path of paths) {
      for (const set of Object.values(MatrixSet)) rows.push({ follow, path, set });
    }
  }
  return rows;
}

/** The line the C program prints for `row`, with `outcome` "ok" or an errno name. */
export function matrixLine(row: MatrixRow, outcome: string): string {
  return `${row.follow ? "follow" : "nofollow"} ${row.path} ${row.set} ${outcome}`;
}

/** Linux's answers, one line per row. */
export function matrixExpected(): string[] {
  const text = readFileSync(join(import.meta.dirname, "staged-open-matrix.expected"), "utf8");
  return text.trimEnd().split("\n");
}
