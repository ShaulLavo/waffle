import { expect, test } from "bun:test";
import {
  compareOwners,
  ownerScriptKind,
  SourceOwners,
  type OwnerSegment,
} from "./codequality-owners.ts";

function owners(source: string, path = "main.ts") {
  return new SourceOwners(path, source, ownerScriptKind(path)!);
}

test("owners follow cccc's names and lines for members, fields, overloads and callbacks", () => {
  const parsed = owners(
    [
      "export class Reader {",
      "  @logged",
      "  run() { return [1].map((value) => value); }",
      "  load = () => 1;",
      "  over(value: string): void;",
      "  over(value: unknown) {}",
      "  options = { start: function named() {}, stop() {} };",
      "}",
      "namespace Tools { export function run() {} }",
      "const handlers = {",
      "  run: () => 2,",
      "};",
    ].join("\n"),
  );
  const reader: OwnerSegment = { kind: "class", name: "Reader", line: 1 };
  expect(parsed.at(3, "run", 1)).toEqual([reader]);
  // A callback's owners stop at its enclosing function.
  expect(parsed.at(3, "<anonymous>", 1)).toEqual([]);
  expect(parsed.at(4, "load", 1)).toEqual([reader]);
  expect(parsed.at(5, "over", 1)).toEqual([reader]);
  expect(parsed.at(6, "over", 1)).toEqual([reader]);
  const options: OwnerSegment = { kind: "object", name: "options", line: 7 };
  expect(parsed.at(7, "named", 1)).toEqual([reader, options]);
  expect(parsed.at(7, "stop", 1)).toEqual([reader, options]);
  expect(parsed.at(9, "run", 1)).toEqual([{ kind: "namespace", name: "Tools", line: 9 }]);
  expect(parsed.at(11, "run", 1)).toEqual([{ kind: "object", name: "handlers", line: 10 }]);
  // A name cccc would not report on that line proves nothing.
  expect(parsed.at(4, "run", 1)).toBeUndefined();
});

test("two same-named functions on one line with different owners are not attributed", () => {
  const parsed = owners("const pair = { a: { run() {} }, b: { run() {} } };\n");
  expect(parsed.at(1, "run", 2)).toBeUndefined();
});

test("a repeated owner name proves nothing once its declaration line changes", () => {
  const source = (header: string) =>
    [`${header} {`, "  run() {}", "}", "namespace Other { class Reader {} }"].join("\n");
  const base = owners(source("class Reader"));
  const current = owners(source("class Reader extends Base"));
  const unchanged = (line: number) => (line === 1 ? undefined : line);
  const verdict = compareOwners(
    base.at(2, "run", 1)!,
    current.at(2, "run", 1)!,
    base,
    current,
    unchanged,
  );
  expect(verdict).toBe("unproven");
});

test("only TypeScript and JavaScript paths are parsed", () => {
  for (const path of ["a.ts", "a.mts", "a.cts", "a.tsx", "a.js", "a.mjs", "a.cjs", "a.JSX"]) {
    expect(ownerScriptKind(path)).toBeDefined();
  }
  for (const path of ["a.rs", "a.go", "a.d", "ts", "dir.ts/file"]) {
    expect(ownerScriptKind(path)).toBeUndefined();
  }
});
