import { expect, test } from "bun:test";
import {
  flattenFunctions,
  parseReport,
  renderReport,
  type FileReport,
  type FunctionReport,
  type Report,
} from "./codequality-report.ts";

function fixture() {
  const grandchild: FunctionReport = {
    name: "grandchild",
    kind: "arrow",
    line: 12,
    cognitive: 11,
    cyclomatic: 5,
  };
  const child: FunctionReport = {
    name: "child",
    kind: "arrow",
    line: 8,
    cognitive: 7,
    cyclomatic: 4,
    children: [grandchild],
  };
  const parent: FunctionReport = {
    name: "parent",
    kind: "function",
    line: 1,
    cognitive: 2,
    cyclomatic: 3,
    children: [child],
  };
  const simple: FunctionReport = {
    name: "simple",
    kind: "function",
    line: 20,
    cognitive: 0,
    cyclomatic: 1,
  };
  const file: FileReport = {
    path: "src/example.ts",
    cognitive: 23,
    cyclomatic: 15,
    functions: [parent, simple],
  };
  const report: Report = {
    files: [file],
    summary: {
      file_count: 1,
      function_count: 4,
      parse_error_count: 0,
      parse_error_file_count: 0,
      cognitive: { sum: 20, max: 11, median: 2, p90: 11, p95: 11 },
      cyclomatic: { sum: 13, max: 5, median: 3, p90: 5, p95: 5 },
    },
  };
  return { report, file, parent, child, grandchild, simple };
}

test("full reports retain raw fields and flatten every nested function exactly once", () => {
  const { report, file, parent } = fixture();
  Object.assign(report, { producer: { version: "fixture" } });
  Object.assign(parent, { future_metadata: true });
  file.parse_errors = [];
  report.summary.parse_error_files = [];
  const text = JSON.stringify(report);
  const parsed = parseReport(text);
  expect(JSON.stringify(parsed)).toBe(text);
  expect(flattenFunctions(parsed).map((entry) => entry.name)).toEqual([
    "parent",
    "child",
    "grandchild",
    "simple",
  ]);
  expect(flattenFunctions(parsed).every((entry) => entry.path === file.path)).toBe(true);
});

test("type-only files are retained when the project contains measurable functions", () => {
  const { report } = fixture();
  report.files.push({ path: "src/types.ts", cognitive: 0, cyclomatic: 1, functions: [] });
  report.summary.file_count = 2;
  expect(parseReport(JSON.stringify(report)).summary.file_count).toBe(2);
});

test("malformed JSON, non-report values and truncated top-only output are rejected", () => {
  expect(() => parseReport('{"files":')).toThrow("Invalid cccc JSON");
  for (const value of [
    null,
    [],
    12,
    "report",
    {},
    { top: [], summary: fixture().report.summary },
  ]) {
    expect(() => parseReport(JSON.stringify(value))).toThrow("Invalid cccc report");
  }
});

test("empty reports and reports containing no functions fail", () => {
  const { report, file } = fixture();
  report.files = [];
  report.summary.file_count = 0;
  expect(() => parseReport(JSON.stringify(report))).toThrow("Empty cccc report");
  report.files = [file];
  file.functions = [];
  report.summary.file_count = 1;
  report.summary.function_count = 0;
  expect(() => parseReport(JSON.stringify(report))).toThrow("Empty cccc report");
});

test("required fields and finite nonnegative integer metrics are validated", () => {
  for (const key of ["parse_error_count", "function_count", "cognitive"]) {
    const { report } = fixture();
    Reflect.deleteProperty(report.summary, key);
    expect(() => parseReport(JSON.stringify(report))).toThrow(`summary.${key}`);
  }
  for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "2", null]) {
    const { report, child } = fixture();
    Object.assign(child, { cognitive: value });
    expect(() => parseReport(JSON.stringify(report))).toThrow("children[0].cognitive");
  }
  const { report, parent } = fixture();
  parent.line = 0;
  expect(() => parseReport(JSON.stringify(report))).toThrow("functions[0].line");
});

test("nested records and optional parse error arrays cannot bypass validation", () => {
  const { report, file, child } = fixture();
  Object.assign(child, { children: [null] });
  expect(() => parseReport(JSON.stringify(report))).toThrow("children[0].children[0]");
  child.children = [];
  Object.assign(file, { parse_errors: "none" });
  expect(() => parseReport(JSON.stringify(report))).toThrow("parse_errors must be an array");
});

test("parse errors fail even when only one side of the summary reports them", () => {
  for (const key of ["parse_error_count", "parse_error_file_count"] as const) {
    const { report } = fixture();
    report.summary[key] = 1;
    expect(() => parseReport(JSON.stringify(report))).toThrow("parse errors");
  }
  const { report, file } = fixture();
  file.parse_errors = ["syntax error on line 3"];
  expect(() => parseReport(JSON.stringify(report))).toThrow("parse errors");
  file.parse_errors = [];
  report.summary.parse_error_files = [file.path];
  expect(() => parseReport(JSON.stringify(report))).toThrow("parse errors");
});

test("filtered functions, mismatched counts and incorrect distribution summaries fail", () => {
  const { report, child } = fixture();
  child.children = [];
  expect(() => parseReport(JSON.stringify(report))).toThrow("summary counts");
  const counted = fixture().report;
  counted.summary.file_count = 2;
  expect(() => parseReport(JSON.stringify(counted))).toThrow("summary counts");
  const percentile = fixture().report;
  percentile.summary.cognitive.p95 = 2;
  expect(() => parseReport(JSON.stringify(percentile))).toThrow("summary.cognitive.p95");
});

test("current scorecard sorts all nested functions without mutating the report", () => {
  const { report } = fixture();
  const before = JSON.stringify(report);
  const parsed = parseReport(before);
  const markdown = renderReport(parsed);
  expect(markdown).toContain("| Functions | 4 |");
  expect(markdown).toContain("| Maximum cognitive | 11 |");
  expect(markdown).toContain("| grandchild | arrow | src/example.ts:12 | 11 | 5 |");
  expect(markdown.indexOf("| grandchild |")).toBeLessThan(markdown.indexOf("| child |"));
  expect(markdown.indexOf("| child |")).toBeLessThan(markdown.indexOf("| parent |"));
  expect(markdown).toContain("No baseline was supplied");
  expect(JSON.stringify(parsed)).toBe(before);
});

test("Markdown cells escape pipes, formatting, HTML, links and line breaks", () => {
  const { report, file, grandchild } = fixture();
  file.path = "src/[link](url)|<file>\\name.ts\r\nnext";
  grandchild.name = "`code`|*bold*_[link](url)<tag>&\nnext";
  const markdown = renderReport(parseReport(JSON.stringify(report)));
  expect(markdown).toContain("\\`code\\`&#124;\\*bold\\*\\_\\[link\\](url)&lt;tag&gt;&amp; next");
  expect(markdown).toContain("src/\\[link\\](url)&#124;&lt;file&gt;\\\\name.ts  next:12");
  expect(markdown).not.toContain("<tag>");
  expect(markdown).not.toContain("\nnext");
});

test("baseline comparisons report aggregate signed deltas without matching functions", () => {
  const current = fixture().report;
  const { report: base, grandchild } = fixture();
  grandchild.cognitive = 15;
  grandchild.cyclomatic = 6;
  base.summary.cognitive = { sum: 24, max: 15, median: 2, p90: 15, p95: 15 };
  base.summary.cyclomatic = { sum: 14, max: 6, median: 3, p90: 6, p95: 6 };
  current.files.push({
    path: "new.ts",
    cognitive: 0,
    cyclomatic: 1,
    functions: [{ name: "new", kind: "function", line: 1, cognitive: 0, cyclomatic: 1 }],
  });
  current.summary.file_count = 2;
  current.summary.function_count = 5;
  current.summary.cyclomatic.sum = 14;
  const markdown = renderReport(
    parseReport(JSON.stringify(current)),
    parseReport(JSON.stringify(base)),
  );
  expect(markdown).toContain("| Functions | 4 | 5 | +1 |");
  expect(markdown).toContain("| Maximum cognitive | 15 | 11 | -4 |");
  expect(markdown).toContain("| P95 cyclomatic | 6 | 5 | -1 |");
  expect(markdown).toContain("without matching functions between revisions");
});

test("the current scorecard is bounded to the twenty highest functions", () => {
  const { report, file } = fixture();
  file.functions = Array.from({ length: 25 }, (_, index) => ({
    name: `function${index}`,
    kind: "function",
    line: index + 1,
    cognitive: index,
    cyclomatic: 1,
  }));
  report.summary.function_count = 25;
  report.summary.cognitive = { sum: 300, max: 24, median: 12, p90: 22, p95: 23 };
  report.summary.cyclomatic = { sum: 25, max: 1, median: 1, p90: 1, p95: 1 };
  const markdown = renderReport(parseReport(JSON.stringify(report)));
  expect(markdown.match(/^\| function\d+ /gm)).toHaveLength(20);
  expect(markdown).toContain("| function24 |");
  expect(markdown).not.toContain("| function4 |");
});
