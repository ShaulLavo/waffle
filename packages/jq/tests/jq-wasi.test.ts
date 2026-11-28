import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { spyOn, test } from "bun:test";
import { createRuntime } from "@waffle-os/runtime";
import { basePackages } from "../../base/src/index.ts";
import {
  runFamilyAcceptance,
  type FamilyAcceptanceSession,
  type LaunchRequest,
} from "../../../tools/family-acceptance.ts";
import { packProgramPackage } from "../../../tools/program-package.ts";
import { jq } from "../src/index.ts";
import { jqWasiDepthLimit, packageRoot, workspaceRoot } from "../scripts/build-config.ts";
import { jqCases } from "./jq-cases.ts";
import { readOracle } from "./record-jq-oracle.ts";

const decoder = new TextDecoder();
const empty = (name: string) => ({ name, programs: [] });
const selectedNames = new Set([
  "version flag",
  "raw top-level string",
  "compact object construction",
  "slurp stream",
  "JSON argument",
  "oniguruma unicode scan and splits",
  "decNumber literal preservation",
  "datetime builtins",
  "environment filter",
  "gh complex query",
  "invalid expression",
  "unknown filter",
  "invalid JSON argument",
  "runtime type error",
  "invalid JSON input",
]);
const selected = jqCases.filter((fixture) => selectedNames.has(fixture.name));

function makeRequest(
  session: FamilyAcceptanceSession,
  args: readonly string[],
  options: {
    readonly executable?: string;
    readonly stdin?: string;
    readonly env?: Readonly<Record<string, string>>;
  } = {},
): LaunchRequest {
  return {
    executable: options.executable ?? "/usr/bin/jq",
    argv: ["jq"].concat(args),
    cwd: "/",
    env: { PATH: "/usr/bin:/bin", PWD: "/", NO_COLOR: "1", ...options.env },
    fds: [
      { child: 0, parent: session.filledPipe(options.stdin ?? "") },
      { child: 1, parent: 1 },
      { child: 2, parent: 2 },
    ],
  };
}

async function runJq(
  session: FamilyAcceptanceSession,
  args: readonly string[],
  options: {
    readonly executable?: string;
    readonly stdin?: string;
    readonly env?: Readonly<Record<string, string>>;
  } = {},
) {
  const launched = makeRequest(session, args, options);
  try {
    return await session.exec(launched);
  } finally {
    session.descriptors.close(launched.fds[0]!.parent);
  }
}

async function proveOracleParity(session: FamilyAcceptanceSession) {
  const oracle = readOracle();
  for (const fixture of selected) {
    const expected = oracle.cases[fixture.name];
    assert.ok(expected, fixture.name);
    const result = await runJq(session, fixture.args, {
      stdin: fixture.stdin,
      env: fixture.env,
    });
    const stdout = decoder.decode(result.stdout);
    const stderr = decoder.decode(result.stderr);
    assert.equal(result.exit.kind, "exited", `${fixture.name}: ${JSON.stringify(result.exit)}`);
    assert.equal(result.exit.code, expected.exit, `${fixture.name}: ${stderr}`);
    assert.equal(stdout, expected.stdout, fixture.name);
    assert.equal(stderr, expected.stderr, fixture.name);
  }
}

async function proveRootFilesystemOperations(session: FamilyAcceptanceSession) {
  await session.filesystem.mkdirp("/mods");
  await session.filesystem.writeFile("/a.json", '{"id":1,"name":"alpha"}\n');
  await session.filesystem.writeFile("/b.json", '{"id":2,"name":"beta"}\n');
  await session.filesystem.writeFile("/filter.jq", 'sub("(?<tag>[a-z]+)"; "<\\(.tag)>")');
  await session.filesystem.writeFile("/raw.txt", "hello from rawfile");
  await session.filesystem.writeFile("/mods/helper.jq", "def twice: . * 2;\n");

  // Multi-file -s must emit one combined array (upstream jq behavior, unlike jaq).
  const multiSlurp = await runJq(session, ["-s", "-c", "map(.id)", "a.json", "b.json"], {
    executable: "/bin/jq",
  });
  assert.equal(multiSlurp.exit.kind === "exited" && multiSlurp.exit.code, 0);
  assert.equal(decoder.decode(multiSlurp.stdout), "[1,2]\n");

  const filterFile = await runJq(session, ["-r", "-f", "filter.jq"], { stdin: '"world"' });
  assert.equal(filterFile.exit.kind === "exited" && filterFile.exit.code, 0);
  assert.equal(decoder.decode(filterFile.stdout), "<world>\n");

  const moduleImport = await runJq(session, ["-n", "-L", "mods", 'include "helper"; 21 | twice']);
  assert.equal(moduleImport.exit.kind === "exited" && moduleImport.exit.code, 0);
  assert.equal(decoder.decode(moduleImport.stdout), "42\n");

  const fileArgs = await runJq(session, [
    "-n",
    "-c",
    "--rawfile",
    "txt",
    "raw.txt",
    "--slurpfile",
    "items",
    "a.json",
    "{txt: $txt, first: $items[0].name}",
  ]);
  assert.equal(fileArgs.exit.kind === "exited" && fileArgs.exit.code, 0);
  assert.equal(decoder.decode(fileArgs.stdout), '{"txt":"hello from rawfile","first":"alpha"}\n');

  const pwdPreserved = await runJq(session, ["-n", "-r", "env.PWD"], {
    env: { PWD: "/preserved-env-pwd" },
  });
  assert.equal(pwdPreserved.exit.kind === "exited" && pwdPreserved.exit.code, 0);
  assert.equal(decoder.decode(pwdPreserved.stdout), "/preserved-env-pwd\n");
}

async function proveBoundedDepthInWorker(session: FamilyAcceptanceSession) {
  const limit = jqWasiDepthLimit;
  const within = await runJq(session, [
    "-n",
    "-c",
    `reduce range(${limit - 1}) as $_ ([]; [.]) | tojson | fromjson | flatten`,
  ]);
  assert.equal(within.exit.kind === "exited" && within.exit.code, 0);
  assert.equal(decoder.decode(within.stdout), "[]\n");

  for (const depth of [limit + 1, 10_001]) {
    const deepInput = await runJq(session, ["."], {
      stdin: `${"[".repeat(depth)}${"]".repeat(depth)}`,
    });
    assert.equal(deepInput.exit.kind, "exited", `depth ${depth} should not trap`);
    assert.equal(deepInput.exit.code, 5, `depth ${depth} exit`);
    assert.match(decoder.decode(deepInput.stderr), /Exceeds depth limit for parsing/);
  }

  const deepPath = await runJq(session, [
    "-n",
    "-r",
    `try setpath([range(${limit + 1}) | 0]; 0) catch .`,
  ]);
  assert.equal(deepPath.exit.kind === "exited" && deepPath.exit.code, 0);
  assert.equal(decoder.decode(deepPath.stdout), "Path too deep\n");

  const deepMerge = await runJq(session, [
    "-n",
    "-r",
    `try (reduce range(${limit + 1}) as $_ ({}; {a: .}) as $x | $x * $x) catch .`,
  ]);
  assert.equal(deepMerge.exit.kind === "exited" && deepMerge.exit.code, 0);
  assert.equal(decoder.decode(deepMerge.stdout), "Object merge too deep\n");
}

async function proveInterruption(session: FamilyAcceptanceSession) {
  session.resetOutput();
  const launched = makeRequest(session, [
    "-n",
    "-r",
    "--unbuffered",
    '"jq-interrupt-ready", (while(true; . + 1) | empty)',
  ]);
  try {
    const running = await session.spawn(launched);
    await session.waitForOutput("jq-interrupt-ready\n");
    await running.interrupt();
    assert.deepEqual(await running.exit, { kind: "signaled", code: 2, status: 130 });
  } finally {
    session.descriptors.close(launched.fds[0]!.parent);
  }
}

async function proveJq(session: FamilyAcceptanceSession) {
  await proveOracleParity(session);
  await proveRootFilesystemOperations(session);
  await proveBoundedDepthInWorker(session);
  await proveInterruption(session);
}

test("optional jq catalog loads lazily and runs through the prepared runtime", async () => {
  assert.ok(basePackages.every((pkg) => pkg.name !== jq.name));
  assert.equal(jq.pick("jq").programs.length, 1);
  assert.throws(() => jq.pick("not-jq"), /Unknown program/);
  const definition = jq.programs[0];
  assert.ok(definition?.wasm);
  const originalFetch = globalThis.fetch;
  let downloads = 0;
  const trackedFetch = Object.assign(
    (...args: Parameters<typeof fetch>) => {
      const input = args[0];
      const url = input instanceof Request ? input.url : String(input);
      if (url === definition.wasm?.href) downloads++;
      return originalFetch(...args);
    },
    { preconnect: originalFetch.preconnect },
  );
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(trackedFetch);
  const runtime = createRuntime({
    filesystem: {
      mode: "memory",
      workerURL: new URL("../../waffle/browser/fs-worker.ts", import.meta.url),
    },
    programs: { onDemand: [jq.pick("jq")] },
  });
  try {
    await runtime.programs.ready;
    assert.equal(downloads, 0);
    assert.equal(runtime.programs.get("jq")?.state.kind, "registered");
    await runFamilyAcceptance({
      runtime,
      workerUrl: new URL("../../waffle/browser/preview1-worker.ts", import.meta.url),
      assets: {
        coreutils: empty("coreutils"),
        findutils: empty("findutils"),
        grep: empty("grep"),
        sed: empty("sed"),
        ripgrep: empty("ripgrep"),
      },
      cases: [{ name: "real jq 1.8.2 through onDemand", family: "coreutils", run: proveJq }],
    });
    assert.equal(downloads, 1);
    assert.equal(runtime.programs.get("jq")?.state.kind, "loaded");
  } finally {
    try {
      await runtime.dispose();
    } finally {
      fetchSpy.mockRestore();
    }
  }
}, 90_000);

function scratchRoot(): string {
  if (process.env.JQ_SCRATCH_ROOT) return process.env.JQ_SCRATCH_ROOT;
  if (existsSync("/work/tmp")) return "/work/tmp";
  return tmpdir();
}

test("packed @waffle-os/jq tarball installs and executes in a clean Waffle consumer", () => {
  const root = scratchRoot();
  mkdirSync(root, { recursive: true });
  const consumer = mkdtempSync(resolve(root, "waffle-jq-packed-"));
  const jqArchive = packProgramPackage(packageRoot);
  try {
    const runtimeArchive = resolve(consumer, "waffle-runtime-local.tgz");
    execFileSync("bun", ["pm", "pack", "--ignore-scripts", "--filename", runtimeArchive], {
      cwd: resolve(workspaceRoot, "packages/waffle"),
      stdio: "pipe",
    });
    writeFileSync(
      resolve(consumer, "package.json"),
      JSON.stringify(
        {
          private: true,
          type: "module",
          dependencies: {
            "@waffle-os/runtime": `file:${runtimeArchive}`,
            "@waffle-os/jq": `file:${jqArchive}`,
          },
          overrides: {
            "@waffle-os/runtime": `file:${runtimeArchive}`,
          },
        },
        null,
        2,
      ),
    );
    execFileSync("bun", ["install", "--ignore-scripts"], { cwd: consumer, stdio: "pipe" });

    const installedJq = resolve(consumer, "node_modules/@waffle-os/jq");
    const notices = readFileSync(resolve(installedJq, "dist/THIRD_PARTY_NOTICES.txt"), "utf8");
    assert.ok(notices.includes("## jq 1.8.2"));
    assert.ok(notices.includes("## oniguruma 6.9.10"));
    assert.ok(notices.includes("Copyright (c) 2016-2024  K.Kosako"));
    assert.ok(notices.includes("Copyright (c) 2017-2024  K.Kosako"));
    assert.ok(notices.includes("## wasi-libc "));
    assert.ok(existsSync(resolve(installedJq, "LICENSE.jq")));
    assert.ok(existsSync(resolve(installedJq, "licenses/oniguruma-COPYING.txt")));
    assert.ok(existsSync(resolve(installedJq, "licenses/wasi-libc.json")));

    const script = [
      'import assert from "node:assert/strict";',
      'import { realpathSync } from "node:fs";',
      'import { resolve } from "node:path";',
      'import { createRuntime } from "@waffle-os/runtime";',
      'import { startCommand } from "@waffle-os/runtime/command";',
      'import { jq } from "@waffle-os/jq";',
      "",
      'const expectedModules = resolve(process.cwd(), "node_modules") + "/";',
      'for (const spec of ["@waffle-os/runtime", "@waffle-os/runtime/command", "@waffle-os/jq"]) {',
      "  assert.ok(realpathSync(new URL(import.meta.resolve(spec))).startsWith(expectedModules), spec);",
      "}",
      "const encoder = new TextEncoder();",
      "const decoder = new TextDecoder();",
      "const runtime = createRuntime({",
      "  filesystem: {",
      '    mode: "memory",',
      '    workerURL: new URL(import.meta.resolve("@waffle-os/runtime/browser/fs-worker")),',
      "  },",
      '  programs: { onDemand: [jq.pick("jq")] },',
      "});",
      "try {",
      "  await runtime.programs.ready;",
      '  await runtime.filesystem.writeFile("/one.json", \'{"n":10}\\n\');',
      '  await runtime.filesystem.writeFile("/two.json", \'{"n":32}\\n\');',
      '  const slurp = await startCommand(runtime, "/bin/jq", {',
      '    filesystem: "runtime-root",',
      '    args: ["-s", "-c", "map(.n) | add", "one.json", "two.json"],',
      '    cwd: "/",',
      '    env: { PATH: "/usr/bin:/bin", NO_COLOR: "1" },',
      "  }).result;",
      '  assert.equal(slurp.exit?.kind === "exited" && slurp.exit.code, 0);',
      '  assert.equal(decoder.decode(slurp.stdout.bytes), "42\\n");',
      '  const regex = await startCommand(runtime, "/usr/bin/jq", {',
      '    filesystem: "runtime-root",',
      `    args: ["-c", ${JSON.stringify('[scan("\\\\p{L}+")]')}],`,
      "    stdin: encoder.encode('\"שלום café 123\"'),",
      '    cwd: "/",',
      '    env: { PATH: "/usr/bin:/bin", NO_COLOR: "1" },',
      "  }).result;",
      '  assert.equal(regex.exit?.kind === "exited" && regex.exit.code, 0);',
      '  assert.equal(decoder.decode(regex.stdout.bytes), \'["שלום","café"]\\n\');',
      '  const deep = await startCommand(runtime, "/usr/bin/jq", {',
      '    filesystem: "runtime-root",',
      '    args: ["."],',
      '    stdin: encoder.encode("[".repeat(600) + "]".repeat(600)),',
      '    cwd: "/",',
      '    env: { PATH: "/usr/bin:/bin", NO_COLOR: "1" },',
      "  }).result;",
      '  assert.equal(deep.exit?.kind === "exited" && deep.exit.code, 5);',
      "  assert.match(decoder.decode(deep.stderr.bytes), /Exceeds depth limit for parsing/);",
      "} finally {",
      "  await runtime.dispose();",
      "}",
      "",
    ].join("\n");
    writeFileSync(resolve(consumer, "check.ts"), script);
    execFileSync("bun", [resolve(consumer, "check.ts")], {
      cwd: consumer,
      stdio: "inherit",
      timeout: 90_000,
    });
  } finally {
    rmSync(consumer, { recursive: true, force: true });
    rmSync(jqArchive, { force: true });
  }
}, 120_000);
