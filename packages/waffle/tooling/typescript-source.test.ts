import { expect, test } from "bun:test";
import { fileUrlPathnameLines, findHandwrittenJavaScript } from "./typescript-source.ts";

test("rejects handwritten JavaScript in source, provenance, and fixture directories", () => {
  const paths = [
    "packages/waffle/core/new.js",
    "packages/coreutils/scripts/new.mjs",
    "tools/new.cjs",
    "packages/coreutils/provenance/new.js",
    "packages/waffle/tests/fixtures/new.mjs",
  ];
  expect(findHandwrittenJavaScript(paths)).toEqual(paths);
});

test("allows only exact generated output and deliberate JavaScript test inputs", () => {
  const generated = "packages/waffle/dist/core/index.js";
  const fixture = "packages/waffle/tests/fixtures/deliberate-input.js";
  const unexpected = [
    "packages/waffle/dist/core/other.js",
    "packages/waffle/tests/fixtures/other-input.cjs",
  ];
  expect(
    findHandwrittenJavaScript([generated, fixture].concat(unexpected), {
      generatedOutput: [generated],
      testInputs: [fixture],
    }),
  ).toEqual(unexpected);
});

test("ignores TypeScript sources and declarations", () => {
  expect(
    findHandwrittenJavaScript([
      "packages/waffle/core/memory-views.ts",
      "packages/waffle/core/memory-views.d.ts",
      "docs/architecture.md",
    ]),
  ).toEqual([]);
});

test("rejects file URL pathname expressions across lines without flagging URL routes or strings", () => {
  const source = `const file = new URL(
  "./file",
  import.meta.url,
).pathname;
const resolved = new URL(".", import.meta.resolve("pkg")).pathname;
const local = new URL("./a", import.meta.url);
const path = local.pathname;
const bare = new URL(import.meta.url).pathname;
const web = new URL("https://example.com", import.meta.url).pathname;
function other() { const local = new URL("https://example.com"); return local.pathname; }
const route = new URL(request.url).pathname;
const example = "new URL(path, import.meta.url).pathname";`;
  expect(fileUrlPathnameLines(source, "sample.ts")).toEqual([1, 5, 7, 8]);
});
