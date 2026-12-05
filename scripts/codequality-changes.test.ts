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
  expect(summary.matched.every((match) => match.evidence === "unchanged-declaration-line")).toBe(
    true,
  );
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

test("a changed declaration pairs only with the lone same-named function in the same hunk", () => {
  const base = report(file("src/main.ts", [fn("signature", 2, 3), fn("moved", 10, 4)]));
  const current = report(file("src/main.ts", [fn("signature", 2, 25), fn("moved", 11, 5)]));
  const summary = summarizeChanges(base, current, changed("@@ -2 +2 @@"));
  expect(
    summary.matched.map(({ before, after, evidence }) => [
      before.name,
      before.cognitive,
      after.cognitive,
      evidence,
    ]),
  ).toEqual([["signature", 3, 25, "same-diff-hunk"]]);
  // A line move the diff does not explain is not evidence of continuity.
  expect(summary.baseOnly.map(({ entry, reason }) => [entry.name, reason])).toEqual([
    ["moved", "no-counterpart"],
  ]);
  expect(summary.currentOnly.map(({ entry, reason }) => [entry.name, reason])).toEqual([
    ["moved", "no-counterpart"],
  ]);
});

test("a function removed in one hunk never pairs with one added in another", () => {
  const ctor = (line: number, cognitive = 0) =>
    fn("constructor", line, cognitive, { kind: "constructor" });
  const arrow = (line: number, cognitive = 0) =>
    fn("<anonymous>", line, cognitive, { kind: "arrow" });
  const base = report(
    file("src/main.ts", [
      ctor(2, 1),
      ctor(8),
      fn("run", 12, 1, { children: [arrow(13, 1), arrow(20)] }),
    ]),
  );
  const current = report(
    file("src/main.ts", [ctor(5), ctor(7), fn("run", 12, 1, { children: [arrow(17), arrow(20)] })]),
  );
  // Lines 2-4 and 13 are deleted; lines 6-8 and 17 are inserted.
  const summary = summarizeChanges(
    base,
    current,
    changed("@@ -2,3 +1,0 @@\n@@ -8,0 +6,3 @@\n@@ -13 +12,0 @@\n@@ -17,0 +17 @@"),
  );
  expect(
    summary.matched.map(({ before, after }) => [before.name, before.line, after.line]),
  ).toEqual([
    ["constructor", 8, 5],
    ["run", 12, 12],
    ["<anonymous>", 20, 20],
  ]);
  expect(summary.baseOnly.map(({ entry, reason }) => [entry.line, reason])).toEqual([
    [2, "no-counterpart"],
    [13, "no-counterpart"],
  ]);
  expect(summary.currentOnly.map(({ entry, reason }) => [entry.line, reason])).toEqual([
    [7, "no-counterpart"],
    [17, "no-counterpart"],
  ]);
});

test("an unchanged declaration line does not pair across different matched parents", () => {
  const base = report(
    file("src/main.ts", [fn("parent", 1, 0, { children: [fn("evaluate", 2, 1)] })]),
  );
  const current = report(
    file("src/main.ts", [
      fn("parent", 1, 0, {
        children: [fn("sibling", 2, 0, { children: [fn("evaluate", 3, 0)] })],
      }),
    ]),
  );
  const summary = summarizeChanges(base, current, changed("@@ -1,0 +2 @@"));
  expect(summary.matched.map(({ before }) => before.name)).toEqual(["parent"]);
  expect(summary.baseOnly.map(({ entry, reason }) => [entry.name, reason])).toEqual([
    ["evaluate", "no-counterpart"],
  ]);
  expect(summary.currentOnly.map(({ entry, reason }) => [entry.name, reason])).toEqual([
    ["sibling", "no-counterpart"],
    ["evaluate", "unmatched-parent"],
  ]);
});

test("repeated names in one scope pair by declaration line: constructors and overloads", () => {
  const ctor = (line: number, cognitive = 1) =>
    fn("constructor", line, cognitive, { kind: "constructor" });
  const base = report(
    file("src/main.ts", [
      fn("over", 1),
      fn("over", 2),
      fn("over", 3, 4),
      ctor(10, 2),
      ctor(20, 3),
      ctor(30, 4),
    ]),
  );
  // Two lines inserted above the second class; its constructor body grew.
  const current = report(
    file("src/main.ts", [
      fn("over", 1),
      fn("over", 2),
      fn("over", 3, 6),
      ctor(10, 2),
      ctor(22, 9),
      ctor(32, 4),
    ]),
  );
  const summary = summarizeChanges(base, current, changed("@@ -15,0 +16,2 @@\n@@ -24 +26 @@"));
  expect(
    summary.matched.map(({ before, after, evidence }) => [
      before.name,
      before.line,
      after.line,
      after.cognitive,
      evidence,
    ]),
  ).toEqual([
    ["over", 1, 1, 1, "unchanged-declaration-line"],
    ["over", 2, 2, 1, "unchanged-declaration-line"],
    ["over", 3, 3, 6, "unchanged-declaration-line"],
    ["constructor", 10, 10, 2, "unchanged-declaration-line"],
    ["constructor", 20, 22, 9, "unchanged-declaration-line"],
    ["constructor", 30, 32, 4, "unchanged-declaration-line"],
  ]);
  expect(summary.baseOnly.concat(summary.currentOnly)).toEqual([]);
});

test("several same-named declarations in one changed hunk stay ambiguous instead of guessing", () => {
  const base = report(
    file("src/main.ts", [
      fn("over", 1, 1),
      fn("over", 2, 2),
      fn("over", 3, 3),
      fn("run", 10, 3, { kind: "method" }),
      fn("run", 20, 7, { kind: "method" }),
    ]),
  );
  const current = report(
    file("src/main.ts", [
      fn("over", 1, 1),
      fn("over", 2, 5),
      fn("over", 3, 6),
      fn("run", 10, 25, { kind: "method" }),
    ]),
  );
  const summary = summarizeChanges(base, current, changed("@@ -2,2 +2,2 @@\n@@ -10 +10 @@"));
  expect(
    summary.matched.map(({ before, evidence }) => [before.name, before.line, evidence]),
  ).toEqual([["over", 1, "unchanged-declaration-line"]]);
  // cccc omits the owning class, so even a lone method in a changed hunk is not paired.
  expect(summary.baseOnly.map(({ entry, reason }) => [entry.name, entry.line, reason])).toEqual([
    ["over", 2, "ambiguous-name"],
    ["over", 3, "ambiguous-name"],
    ["run", 10, "ambiguous-name"],
    ["run", 20, "no-counterpart"],
  ]);
  expect(summary.currentOnly.map(({ entry, reason }) => [entry.name, entry.line, reason])).toEqual([
    ["over", 2, "ambiguous-name"],
    ["over", 3, "ambiguous-name"],
    ["run", 10, "ambiguous-name"],
  ]);
});

test("members never pair by hunk because their owning class is unknown", () => {
  for (const kind of ["method", "constructor", "getter", "setter"]) {
    const member = (line: number, cognitive: number) => fn(kind, line, cognitive, { kind });
    const base = report(file("src/main.ts", [member(2, 1), fn("helper", 3, 1)]));
    const current = report(file("src/main.ts", [member(3, 0), fn("helper", 2, 4)]));
    const summary = summarizeChanges(base, current, changed("@@ -2,2 +2,2 @@"));
    expect(summary.matched.map(({ before }) => before.name)).toEqual(["helper"]);
    expect(summary.baseOnly.map(({ reason }) => reason)).toEqual(["ambiguous-name"]);
    expect(summary.currentOnly.map(({ reason }) => reason)).toEqual(["ambiguous-name"]);
  }
});

test("same-named object-literal members under one parent pair by declaration line", () => {
  const getter = (line: number, cognitive = 1) => fn("get", line, cognitive, { kind: "arrow" });
  const base = report(
    file("src/main.ts", [fn("borrow", 1, 1, { children: [getter(5), getter(12, 2)] })]),
  );
  const current = report(
    file("src/main.ts", [fn("borrow", 1, 1, { children: [getter(6), getter(13, 4)] })]),
  );
  const summary = summarizeChanges(base, current, changed("@@ -3,0 +4 @@"));
  expect(
    summary.matched.map(({ before, after }) => [before.name, before.line, after.line]),
  ).toEqual([
    ["borrow", 1, 1],
    ["get", 5, 6],
    ["get", 12, 13],
  ]);
  expect(summary.baseOnly.concat(summary.currentOnly)).toEqual([]);
});

test("anonymous callbacks, including several on one line, pair in source order", () => {
  const arrow = (line: number, cognitive = 0, children?: FunctionReport[]) =>
    fn("<anonymous>", line, cognitive, { kind: "arrow", children });
  const base = report(
    file("src/main.ts", [
      fn("chain", 1, 1, { children: [arrow(2, 1), arrow(2, 2)] }),
      arrow(10, 0, [arrow(11)]),
    ]),
  );
  const current = report(
    file("src/main.ts", [
      fn("chain", 1, 1, { children: [arrow(2, 1), arrow(2, 2)] }),
      arrow(12, 0, [arrow(13, 5)]),
    ]),
  );
  const summary = summarizeChanges(base, current, changed("@@ -5,0 +6,2 @@"));
  expect(
    summary.matched.map(({ before, after }) => [before.line, after.line, after.cognitive]),
  ).toEqual([
    [1, 1, 1],
    [2, 2, 1],
    [2, 2, 2],
    [10, 12, 0],
    [11, 13, 5],
  ]);
  expect(summary.baseOnly.concat(summary.currentOnly)).toEqual([]);
});

test("named functions nested in anonymous callbacks pair through their unchanged lines", () => {
  for (const name of ["<anonymous>", "<closure>"]) {
    const base = report(
      file("src/main.ts", [
        fn(name, 1, 1, {
          kind: "arrow",
          children: [fn("terminate", 3, 1, { kind: "method" }), fn("connect", 6)],
        }),
      ]),
    );
    const current = report(
      file("src/main.ts", [
        fn(name, 1, 1, {
          kind: "arrow",
          children: [fn("terminate", 3, 4, { kind: "method" }), fn("connect", 6)],
        }),
      ]),
    );
    const summary = summarizeChanges(base, current, changed("@@ -4 +4 @@"));
    expect(summary.matched.map(({ after }) => [after.name, after.cognitive])).toEqual([
      [name, 1],
      ["terminate", 4],
      ["connect", 1],
    ]);
    expect(summary.baseOnly.concat(summary.currentOnly)).toEqual([]);
  }
});

test("a changed declaration still anchors its children, including an anonymous wrapper", () => {
  const base = report(
    file("src/main.ts", [
      fn("scriptLaunch", 1, 2, {
        children: [fn("<anonymous>", 6, 0, { kind: "arrow", children: [fn("fallback", 7)] })],
      }),
    ]),
  );
  const current = report(
    file("src/main.ts", [
      fn("scriptLaunch", 1, 1, {
        children: [fn("<anonymous>", 9, 0, { kind: "arrow", children: [fn("fallback", 10)] })],
      }),
    ]),
  );
  const summary = summarizeChanges(base, current, changed("@@ -1 +1,4 @@"));
  expect(
    summary.matched.map(({ before, after, evidence }) => [before.name, after.line, evidence]),
  ).toEqual([
    ["scriptLaunch", 1, "same-diff-hunk"],
    ["<anonymous>", 9, "unchanged-declaration-line"],
    ["fallback", 10, "unchanged-declaration-line"],
  ]);
  // Descendants keep their own evidence but carry the weaker evidence of the enclosing pair.
  expect(summary.matched.map(({ withinHunkMatch }) => withinHunkMatch)).toEqual([
    false,
    true,
    true,
  ]);
  expect(summary.baseOnly.concat(summary.currentOnly)).toEqual([]);
});

test("line mapping agrees with a direct walk of the hunks at every boundary", () => {
  const hunks =
    "@@ -0,0 +1,2 @@\n@@ -3,2 +5 @@\n@@ -7,0 +9,3 @@\n@@ -9 +12,0 @@\n@@ -12,2 +15,2 @@";
  const parsed = parseDiffHunks(hunks);
  const expected = (line: number): number | undefined => {
    let delta = 0;
    for (const hunk of parsed) {
      const end = hunk.oldStart + hunk.oldCount;
      if (hunk.oldCount === 0 ? line <= hunk.oldStart : line < hunk.oldStart) return line + delta;
      if (line < end) return undefined;
      delta += hunk.newCount - hunk.oldCount;
    }
    return line + delta;
  };
  const lines = Array.from({ length: 16 }, (_, index) => index + 1);
  const base = report(
    file(
      "src/main.ts",
      lines.map((line) => fn(`f${line}`, line)),
    ),
  );
  const mapped = lines.flatMap((line) => {
    const target = expected(line);
    return target === undefined ? [] : [fn(`f${line}`, target)];
  });
  const summary = summarizeChanges(base, report(file("src/main.ts", mapped)), changed(hunks));
  expect(summary.matched.map(({ before, after }) => [before.line, after.line])).toEqual(
    lines.flatMap((line) => {
      const target = expected(line);
      return target === undefined ? [] : [[line, target]];
    }),
  );
  expect(summary.baseOnly.map(({ entry }) => entry.line)).toEqual(
    lines.filter((line) => expected(line) === undefined),
  );
});

test("anonymous callbacks in a changed hunk pair only when each side has one", () => {
  const arrow = (line: number, cognitive = 0) =>
    fn("<anonymous>", line, cognitive, { kind: "arrow" });
  const base = report(
    file("src/main.ts", [fn("run", 1, 1, { children: [arrow(2, 1), arrow(3, 2)] })]),
  );
  const single = report(
    file("src/main.ts", [fn("run", 1, 1, { children: [arrow(2, 4), arrow(3, 2)] })]),
  );
  const one = summarizeChanges(base, single, changed("@@ -2 +2 @@"));
  expect(one.matched.map(({ after, evidence }) => [after.line, evidence])).toEqual([
    [1, "unchanged-declaration-line"],
    [2, "same-diff-hunk"],
    [3, "unchanged-declaration-line"],
  ]);
  const both = report(
    file("src/main.ts", [fn("run", 1, 1, { children: [arrow(2, 4), arrow(3, 5)] })]),
  );
  const two = summarizeChanges(base, both, changed("@@ -2,2 +2,2 @@"));
  expect(two.matched.map(({ after }) => after.name)).toEqual(["run"]);
  expect(two.baseOnly.concat(two.currentOnly).map(({ reason }) => reason)).toEqual([
    "anonymous",
    "anonymous",
    "anonymous",
    "anonymous",
  ]);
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

test("children of a removed or added function report the unmatched parent", () => {
  const base = report(
    file("src/main.ts", [
      fn("removed", 1, 1, { children: [fn("child", 3, 1, { children: [fn("grandchild", 5)] })] }),
    ]),
  );
  const current = report(file("src/main.ts", [fn("added", 1, 1, { children: [fn("helper", 3)] })]));
  const summary = summarizeChanges(base, current, changed("@@ -1,5 +1,3 @@"));
  expect(summary.matched).toEqual([]);
  expect(summary.baseOnly.map(({ entry, reason }) => [entry.name, reason])).toEqual([
    ["removed", "no-counterpart"],
    ["child", "unmatched-parent"],
    ["grandchild", "unmatched-parent"],
  ]);
  expect(summary.currentOnly.map(({ entry, reason }) => [entry.name, reason])).toEqual([
    ["added", "no-counterpart"],
    ["helper", "unmatched-parent"],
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
  expect(summary.matched.map(({ after }) => after.name)).toEqual(["same", "<anonymous>"]);
  expect(JSON.stringify({ base, current })).toBe(original);
  expect(() =>
    summarizeChanges(base, current, [
      { path, status: "modified", hunks: [] },
      { path: `./${path}`, status: "modified", hunks: [] },
    ]),
  ).toThrow("Duplicate changed file");
});
