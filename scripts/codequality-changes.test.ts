import { expect, test } from "bun:test";
import { parseDiffHunks, summarizeChanges, type ChangedFile } from "./codequality-changes.ts";
import {
  flattenFunctions,
  type FileReport,
  type FunctionReport,
  type Report,
} from "./codequality-report.ts";

function fn(
  name: string,
  line: number,
  cognitive = 1,
  extra: Partial<FunctionReport> = {},
): FunctionReport {
  return { name, kind: "function", line, cognitive, cyclomatic: cognitive + 1, ...extra };
}

function file(path: string, functions: FunctionReport[] = []): FileReport {
  return { path, cognitive: 0, cyclomatic: 0, functions };
}

function report(...files: FileReport[]): Report {
  return {
    files,
    summary: {
      file_count: files.length,
      function_count: 0,
      parse_error_count: 0,
      parse_error_file_count: 0,
      cognitive: { sum: 0, max: 0, median: 0, p90: 0, p95: 0 },
      cyclomatic: { sum: 0, max: 0, median: 0, p90: 0, p95: 0 },
    },
  };
}

function changed(hunks: string): ChangedFile[] {
  return [{ path: "src/main.ts", status: "modified", hunks: parseDiffHunks(hunks) }];
}

test("diff headers retain insertions, deletions, omitted counts and accumulated line shifts", () => {
  expect(
    parseDiffHunks(
      [
        "diff --git a/main.ts b/main.ts",
        "@@ -0,0 +1,2 @@",
        "+// preamble",
        "+// second line",
        "@@ -4 +6,2 @@ function main() {",
        "-before",
        "+after",
        "+another",
        "@@ -10,2 +12,0 @@",
        "-removed",
        "-removed too",
      ].join("\n"),
    ),
  ).toEqual([
    { oldStart: 0, oldCount: 0, newStart: 1, newCount: 2 },
    { oldStart: 4, oldCount: 1, newStart: 6, newCount: 2 },
    { oldStart: 10, oldCount: 2, newStart: 12, newCount: 0 },
  ]);
  expect(parseDiffHunks("old mode 100644\nnew mode 100755\n")).toEqual([]);
  // Git copies the enclosing line as a section heading, including JS line separators.
  expect(parseDiffHunks("@@ -3 +3,2 @@ /** a\u2028b */ function run() {")).toEqual([
    { oldStart: 3, oldCount: 1, newStart: 3, newCount: 2 },
  ]);
});

test("malformed, unsafe and inconsistent diff ranges cannot become trusted line maps", () => {
  for (const patch of [
    "@@ malformed @@",
    "@@@ -1,1 -1,1 +1,1 @@@",
    "@@ -0 +1 @@",
    "@@ -1,0 +1,0 @@",
    "@@ -9007199254740992 +9007199254740992 @@",
    "@@ -1,2 +1 @@\n@@ -2 +1 @@",
    "@@ -3 +4 @@",
  ]) {
    expect(() => parseDiffHunks(patch)).toThrow("Invalid diff hunk");
  }
});

test("a local 3-to-25 increase is included with unchanged-score neighbors in the changed file", () => {
  const unrelated = file("src/unrelated.ts", [fn("larger", 1, 100)]);
  const base = report(file("src/main.ts", [fn("edited", 1, 3), fn("neighbor", 20, 1)]), unrelated);
  const current = report(
    file("src/main.ts", [fn("edited", 1, 25), fn("neighbor", 20, 1)]),
    unrelated,
  );
  const summary = summarizeChanges(base, current, changed("@@ -5 +5 @@"));
  expect(
    summary.matched.map(({ before, after }) => [before.name, before.cognitive, after.cognitive]),
  ).toEqual([
    ["edited", 3, 25],
    ["neighbor", 1, 1],
  ]);
  expect(
    summary.matched.every((match) => match.evidence === "unique-name-and-unchanged-start-line"),
  ).toBe(true);
  expect(summary.currentOnly).toEqual([]);
  expect(summary.baseOnly).toEqual([]);
});

test("insertion boundaries leave the preceding declaration fixed and move only following lines", () => {
  const base = report(file("src/main.ts", [fn("before", 2), fn("boundary", 5), fn("after", 6)]));
  const current = report(file("src/main.ts", [fn("before", 2), fn("boundary", 5), fn("after", 9)]));
  const summary = summarizeChanges(base, current, changed("@@ -5,0 +6,3 @@"));
  expect(summary.matched.map(({ before, after }) => [before.line, after.line])).toEqual([
    [2, 2],
    [5, 5],
    [6, 9],
  ]);
});

test("multiple insertions and deletions map later declarations without relying on line equality", () => {
  const base = report(file("src/main.ts", [fn("start", 1), fn("middle", 6), fn("end", 20)]));
  const current = report(file("src/main.ts", [fn("start", 3), fn("middle", 8), fn("end", 19)]));
  const summary = summarizeChanges(base, current, changed("@@ -0,0 +1,2 @@\n@@ -10,3 +11,0 @@"));
  expect(summary.matched.map(({ after }) => after.name)).toEqual(["start", "middle", "end"]);
});

test("changed signatures and unexplained line moves remain unmatched without zero-valued counterparts", () => {
  const base = report(file("src/main.ts", [fn("signature", 2, 3), fn("moved", 10, 4)]));
  const current = report(file("src/main.ts", [fn("signature", 2, 25), fn("moved", 11, 5)]));
  const summary = summarizeChanges(base, current, changed("@@ -2 +2 @@"));
  expect(summary.matched).toEqual([]);
  expect(
    summary.baseOnly.map(({ entry, reason }) => [entry.name, entry.cognitive, reason]),
  ).toEqual([
    ["signature", 3, "changed-declaration"],
    ["moved", 4, "changed-declaration"],
  ]);
  expect(
    summary.currentOnly.map(({ entry, reason }) => [entry.name, entry.cognitive, reason]),
  ).toEqual([
    ["signature", 25, "changed-declaration"],
    ["moved", 5, "changed-declaration"],
  ]);
});

test("duplicate method names on either side stay ambiguous even when their lines coincide", () => {
  const base = report(
    file("src/main.ts", [
      fn("run", 2, 3, { kind: "method" }),
      fn("run", 20, 7, { kind: "method" }),
    ]),
  );
  const current = report(file("src/main.ts", [fn("run", 2, 25, { kind: "method" })]));
  for (const [before, after] of [
    [base, current],
    [current, base],
  ] as const) {
    const summary = summarizeChanges(before, after, changed(""));
    expect(summary.matched).toEqual([]);
    expect(summary.baseOnly.concat(summary.currentOnly).map(({ reason }) => reason)).toEqual([
      "ambiguous-name",
      "ambiguous-name",
      "ambiguous-name",
    ]);
  }
});

test("distinct matched function parents disambiguate repeated child names", () => {
  const base = report(
    file("src/main.ts", [
      fn("first", 1, 1, { children: [fn("work", 3)] }),
      fn("second", 10, 1, { children: [fn("work", 12)] }),
    ]),
  );
  const current = report(
    file("src/main.ts", [
      fn("first", 1, 1, { children: [fn("work", 3, 8)] }),
      fn("second", 10, 1, { children: [fn("work", 12, 2)] }),
    ]),
  );
  const summary = summarizeChanges(base, current, changed("@@ -5 +5 @@\n@@ -14 +14 @@"));
  expect(summary.matched.map(({ before, after }) => [before.name, after.cognitive])).toEqual([
    ["first", 1],
    ["work", 8],
    ["second", 1],
    ["work", 2],
  ]);
});

test("anonymous functions and their named descendants never acquire confident deltas", () => {
  for (const name of ["<anonymous>", "<closure>"]) {
    const base = report(file("src/main.ts", [fn(name, 1, 1, { children: [fn("child", 3)] })]));
    const current = structuredClone(base);
    const summary = summarizeChanges(base, current, changed(""));
    expect(summary.matched).toEqual([]);
    expect(summary.baseOnly.map(({ reason }) => reason)).toEqual(["anonymous", "ambiguous-parent"]);
    expect(summary.currentOnly.map(({ reason }) => reason)).toEqual([
      "anonymous",
      "ambiguous-parent",
    ]);
  }
});

test("children need every parent to match even when their own declaration lines survive", () => {
  const base = report(
    file("src/main.ts", [
      fn("parent", 1, 1, {
        children: [fn("child", 3, 1, { children: [fn("grandchild", 5)] })],
      }),
    ]),
  );
  const summary = summarizeChanges(base, structuredClone(base), changed("@@ -1 +1 @@"));
  expect(summary.matched).toEqual([]);
  expect(summary.currentOnly.map(({ reason }) => reason)).toEqual([
    "changed-declaration",
    "ambiguous-parent",
    "ambiguous-parent",
  ]);
});

test("a renamed or extracted function in an existing file is represented on both sides", () => {
  const base = report(file("src/main.ts", [fn("oldName", 1, 9)]));
  const current = report(file("src/main.ts", [fn("newName", 1, 2), fn("helper", 10, 7)]));
  const summary = summarizeChanges(base, current, changed("@@ -1 +1 @@\n@@ -8,0 +9,4 @@"));
  expect(summary.matched).toEqual([]);
  expect(summary.baseOnly.map(({ entry, reason }) => [entry.name, reason])).toEqual([
    ["oldName", "no-counterpart"],
  ]);
  expect(summary.currentOnly.map(({ entry, reason }) => [entry.name, reason])).toEqual([
    ["newName", "no-counterpart"],
    ["helper", "no-counterpart"],
  ]);
});

test("file renames stay as added/deleted entries and untracked functions remain distinct", () => {
  const base = report(file("old.ts", [fn("same", 1, 8)]));
  const current = report(file("new.ts", [fn("same", 1, 2)]), file("local.ts", [fn("draft", 1, 4)]));
  const summary = summarizeChanges(base, current, [
    { path: "old.ts", status: "deleted" },
    { path: "new.ts", status: "added" },
    { path: "local.ts", status: "untracked" },
  ]);
  expect(summary.matched).toEqual([]);
  expect(
    summary.baseOnly.map(({ entry, reason }) => [entry.path, entry.cognitive, reason]),
  ).toEqual([["old.ts", 8, "deleted-file"]]);
  expect(
    summary.currentOnly.map(({ entry, reason }) => [entry.path, entry.cognitive, reason]),
  ).toEqual([
    ["new.ts", 2, "added-file"],
    ["local.ts", 4, "untracked-file"],
  ]);
});

test("an explicit empty line map differs from missing diff evidence", () => {
  const base = report(file("src/main.ts", [fn("same", 1)]));
  expect(summarizeChanges(base, base, changed("")).matched).toHaveLength(1);
  const unavailable = summarizeChanges(base, base, [{ path: "src/main.ts", status: "modified" }]);
  expect(unavailable.matched).toEqual([]);
  expect(unavailable.baseOnly[0]?.reason).toBe("no-line-map");
  expect(unavailable.currentOnly[0]?.reason).toBe("no-line-map");
});

test("coverage retains measured files with no functions and paths absent from analyzer output", () => {
  const base = report(file("./src/types.ts"));
  const current = report(file("src/types.ts"));
  const summary = summarizeChanges(base, current, [
    { path: "src/types.ts", status: "modified", hunks: [] },
    { path: "docs/readme.md", status: "added" },
  ]);
  expect(summary.files).toEqual([
    {
      path: "src/types.ts",
      status: "modified",
      baseMeasured: true,
      currentMeasured: true,
      baseFunctions: 0,
      currentFunctions: 0,
    },
    {
      path: "docs/readme.md",
      status: "added",
      baseMeasured: false,
      currentMeasured: false,
      baseFunctions: 0,
      currentFunctions: 0,
    },
  ]);
  expect(summary.matched).toEqual([]);
  expect(summary.baseOnly).toEqual([]);
  expect(summary.currentOnly).toEqual([]);
});

test("every function in changed files is covered once per side without modifying either report", () => {
  const path = "src/odd\tname\nfile.ts";
  const base = report(file(`./${path}`, [fn("same", 1), fn("gone", 5), fn("<anonymous>", 8)]));
  const current = report(file(path, [fn("same", 1, 3), fn("added", 5), fn("<anonymous>", 8)]));
  const original = JSON.stringify({ base, current });
  const summary = summarizeChanges(base, current, [{ path, status: "modified", hunks: [] }]);
  const coveredBefore = summary.matched
    .map(({ before }) => before)
    .concat(summary.baseOnly.map(({ entry }) => entry));
  const coveredAfter = summary.matched
    .map(({ after }) => after)
    .concat(summary.currentOnly.map(({ entry }) => entry));
  expect(coveredBefore).toHaveLength(flattenFunctions(base).length);
  expect(coveredAfter).toHaveLength(flattenFunctions(current).length);
  expect(new Set(coveredBefore).size).toBe(coveredBefore.length);
  expect(new Set(coveredAfter).size).toBe(coveredAfter.length);
  expect(summary.matched).toHaveLength(1);
  expect(JSON.stringify({ base, current })).toBe(original);
  expect(() =>
    summarizeChanges(base, current, [
      { path, status: "modified", hunks: [] },
      { path: `./${path}`, status: "modified", hunks: [] },
    ]),
  ).toThrow("Duplicate changed file");
});
