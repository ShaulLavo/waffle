import { expect, test } from "bun:test";
import { bootstrapLookupScript } from "./bootstrap-lookup-script.ts";
import {
  fileUrlPathnameLines,
  findHandwrittenJavaScript,
  liveTransportConstructorLines,
  DELETED_OWNER_TRANSPORT,
  deletedOwnerTransportLines,
} from "./typescript-source.ts";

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

test("rejects direct module URL pathname expressions, including multiline syntax", () => {
  const source = `const first = new URL("./file", import.meta.url).pathname;
const second = new URL(
  "./file",
  import . meta
    . url,
).pathname;
const route = new URL(request.url).pathname;
const local = new URL("./file", import.meta.url);
const indirect = local.pathname;
const example = "new URL(path, import.meta.url).pathname";`;
  expect(fileUrlPathnameLines(source, "sample.ts")).toEqual([1, 2]);
});

// A hang cap, not a timing: each check type-checks a program against lib.dom.d.ts, about 1.6 s
// unloaded and 9 to 10 s on a contended CPU.
test("requires captured channel constructors in runtime source outside dedicated services", () => {
  const source = `new MessageChannel();
new globalThis
  .BroadcastChannel("transport");
new (self["MessageChannel"])();
new MessageChannelConstructor();
const example = "new MessageChannel()";`;
  expect(liveTransportConstructorLines(source, "packages/waffle/browser/shared-fs.ts")).toEqual([
    1, 2, 4,
  ]);
  expect(
    liveTransportConstructorLines(source, "packages/waffle/vfs/worker/kernel-worker.ts"),
  ).toEqual([]);
  expect(
    liveTransportConstructorLines(
      'new Worker("./worker.js");',
      "packages/waffle/browser/worker/source.ts",
    ),
  ).toEqual([]);
  const jsx = "const host = <Widget channel={new MessageChannel()} />;";
  expect(liveTransportConstructorLines(jsx, "packages/waffle/browser/host.tsx")).toEqual([1]);
  expect(liveTransportConstructorLines(source, "packages/waffle/browser/host.test.tsx")).toEqual(
    [],
  );
  expect(liveTransportConstructorLines(source, "packages/waffle/tests/host.ts")).toEqual([]);
}, 60_000);

// A hang cap, not a timing: it starts Node and Bun cold. Each runtime is killed after
// `childLimitMs`, so both fit inside the test's cap and `finally` still removes the fixture.
const childLimitMs = 12_000;
test("installed bootstrap lookup runs under Node and Bun from a spaced path", async () => {
  const { mkdtemp, mkdir, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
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
    await writeFile(join(dir, "bootstrap-lookup.mjs"), bootstrapLookupScript);
    for (const runtime of ["node", "bun"])
      await promisify(execFile)(runtime, ["bootstrap-lookup.mjs"], {
        cwd: dir,
        timeout: childLimitMs,
        killSignal: "SIGKILL",
      });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

test("rejects every deleted owner-transport identifier outside the allowlist", () => {
  const source = DELETED_OWNER_TRANSPORT.map((name) => `const x = ${name};`).join("\n");
  expect(deletedOwnerTransportLines(source, "packages/waffle/browser/new.ts", {})).toEqual(
    DELETED_OWNER_TRANSPORT.map(
      (name, index) => `packages/waffle/browser/new.ts:${index + 1} ${name}`,
    ),
  );
  // Explicit protocol names removed from the owner channel are flagged in type and literal form.
  const protocolProbe = [
    "type Legacy = OwnerImageMessage;",
    'const reply = { type: "spawn-reply" };',
    'const done = { type: "image-spawn-complete" };',
  ].join("\n");
  expect(deletedOwnerTransportLines(protocolProbe, "packages/waffle/proc/probe.ts", {})).toEqual([
    "packages/waffle/proc/probe.ts:1 OwnerImageMessage",
    "packages/waffle/proc/probe.ts:2 spawn-reply",
    "packages/waffle/proc/probe.ts:3 image-spawn-complete",
  ]);
  // Longer identifiers that merely contain a deleted name are someone else's.
  expect(deletedOwnerTransportLines("fenceKernelLane(); rebindSpawnPorts();", "a.ts", {})).toEqual(
    [],
  );
  expect(deletedOwnerTransportLines(source, "a.ts", { "a.ts": "reason" })).toEqual([]);
});
