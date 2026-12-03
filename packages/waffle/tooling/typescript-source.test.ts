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
const modulePath = new URL(import.meta.resolve("./file")).pathname;
const moduleUrl = import.meta.resolve("./file");
const indirect = new URL(moduleUrl).pathname;
function route(local: URL) { return local.pathname; }
const web = new URL("https://example.com", import.meta.url).pathname;
function other() { const local = new URL("https://example.com"); return local.pathname; }
const route = new URL(request.url).pathname;
const example = "new URL(path, import.meta.url).pathname";`;
  expect(fileUrlPathnameLines(source, "sample.ts")).toEqual([1, 5, 7, 8, 9, 11]);
});

test("installed bootstrap lookup runs under Node and Bun from a spaced path", async () => {
  const { mkdtemp, mkdir, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const dir = await mkdtemp(join(tmpdir(), "waffle bootstrap space "));
  try {
    const runtime = join(dir, "node_modules/@waffle-os/runtime");
    const pageRunner = join(runtime, "dist/testing/page-runner");
    await mkdir(pageRunner, { recursive: true });
    await writeFile(
      join(runtime, "package.json"),
      JSON.stringify({
        type: "module",
        exports: { "./testing/page-runner/framework": "./dist/testing/page-runner/framework.js" },
      }),
    );
    const bootstrap = "x".repeat(1100);
    await writeFile(join(pageRunner, "framework-bootstrap.js"), bootstrap);
    await writeFile(
      join(pageRunner, "framework.js"),
      `export function createFrameworkHost() { return { mount() {}, async run(fn) { await fn(() => {}); }, instrumentDocument() { return '<head><script>window.__waffleFrameworkConfiguration=' + ${JSON.stringify(bootstrap)}; } }; }`,
    );
    const source = await readFile(join(import.meta.dir, "tarball-smoke.ts"), "utf8");
    const match = /const bootstrapLookupScript = `([\s\S]*?)`;/u.exec(source);
    expect(match).not.toBeNull();
    const script = match?.[1];
    if (!script) throw new Error("bootstrap lookup script not found");
    await writeFile(join(dir, "bootstrap-lookup.mjs"), script.replaceAll("\\\\", "\\"));
    for (const runtime of ["node", "bun"])
      execFileSync(runtime, ["bootstrap-lookup.mjs"], { cwd: dir });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
