import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { runEvaluator } from "../tests/evaluator-command.ts";
import {
  jqConfigureArgs,
  jqWasiDepthLimit,
  packageRoot,
  source,
  workspaceRoot,
} from "./build-config.ts";

const guest = resolve(packageRoot, "dist/jq.wasm");
const testsRoot = resolve(source, "tests");
const wasiHarness = resolve(workspaceRoot, "tools/program-wasi-command.ts");

// Upstream tests/jq.test has 532 general cases before the #3413 / CVE-2026
// depth-10000 tests (which assume MAX_*_DEPTH == 10000). Bounded WASI depth
// enforcement at jqWasiDepthLimit (512) is verified explicitly below.
const upstreamJqGeneralTestCount = 532;

function scratchRoot(): string {
  if (process.env.JQ_SCRATCH_ROOT) return process.env.JQ_SCRATCH_ROOT;
  if (existsSync("/work/tmp")) return "/work/tmp";
  return tmpdir();
}

function runWasm(
  label: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly stdin?: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly preopens?: Readonly<Record<string, string>>;
    readonly timeoutMs?: number;
  } = {},
) {
  const harnessArgs: string[] = [
    "--no-warnings=ExperimentalWarning",
    wasiHarness,
    "--cwd",
    options.cwd ?? "/",
    "--argv0",
    "jq",
  ];
  for (const [guestPath, hostPath] of Object.entries(options.preopens ?? {})) {
    harnessArgs.push("--dir", `${guestPath}=${hostPath}`);
  }
  for (const [key, value] of Object.entries(options.env ?? {})) {
    harnessArgs.push("--env", `${key}=${value}`);
  }
  harnessArgs.push("--", guest);
  const result = runEvaluator(
    {
      name: label,
      executable: process.execPath,
      args: harnessArgs.concat(args),
      input: options.stdin ?? "",
    },
    options.timeoutMs ?? 15_000,
  );
  assert.equal(result.signal, null, `${label}: unexpected signal ${result.signal}`);
  assert.ok(typeof result.status === "number", `${label}: missing exit status`);
  return result;
}

function runUpstreamSuite(
  suiteFile: string,
  options: {
    readonly jqArgs?: readonly string[];
    readonly suiteArgs?: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
  } = {},
) {
  const testData = readFileSync(resolve(testsRoot, suiteFile), "utf8");
  const args = (options.jqArgs ?? []).concat(["--run-tests"], options.suiteArgs ?? []);
  const result = runWasm(`upstream ${suiteFile}`, args, {
    stdin: testData,
    env: options.env,
    preopens: { "/tests": testsRoot },
    timeoutMs: 15_000,
  });
  assert.equal(result.status, 0, `${suiteFile} failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout.trim().split("\n").at(-1) ?? "";
}

function verifyBuildConfiguration() {
  const result = runWasm("build configuration", ["--build-configuration"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), jqConfigureArgs.join(" "));
  assert.doesNotMatch(result.stdout, /\/work\/|\/home\/|\/tmp\/|sysroot|wasi-sdk/);
}

function verifyNativeNonRootCwd() {
  const base = scratchRoot();
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(resolve(base, "waffle-jq-cwd-"));
  try {
    mkdirSync(resolve(root, "work/sub/mods"), { recursive: true });
    mkdirSync(resolve(root, "wrong/mods"), { recursive: true });
    writeFileSync(resolve(root, "work/sub/a.json"), '{"id":1,"name":"sub-alpha"}\n');
    writeFileSync(resolve(root, "work/sub/b.json"), '{"id":2,"name":"sub-beta"}\n');
    writeFileSync(resolve(root, "work/sub/filter.jq"), 'sub("(?<tag>[a-z]+)"; "<\\(.tag)>")');
    writeFileSync(resolve(root, "work/sub/raw.txt"), "sub-raw-value");
    writeFileSync(resolve(root, "work/sub/mods/helper.jq"), "def twice: . * 2;\n");
    writeFileSync(resolve(root, "wrong/a.json"), '{"id":999,"name":"wrong-decoy"}\n');
    writeFileSync(resolve(root, "wrong/b.json"), '{"id":998,"name":"wrong-decoy"}\n');
    writeFileSync(resolve(root, "wrong/filter.jq"), '"WRONG"');
    writeFileSync(resolve(root, "wrong/raw.txt"), "wrong-raw-value");
    writeFileSync(resolve(root, "wrong/mods/helper.jq"), "def twice: 0;\n");

    const variants: readonly {
      readonly label: string;
      readonly env: Readonly<Record<string, string>>;
      readonly expectedPwd: string;
    }[] = [
      { label: "absent PWD", env: { NO_COLOR: "1" }, expectedPwd: "null\n" },
      { label: "forged PWD", env: { PWD: "/wrong", NO_COLOR: "1" }, expectedPwd: '"/wrong"\n' },
    ];

    for (const variant of variants) {
      const common = { cwd: "/work/sub", preopens: { "/": root }, env: variant.env };
      const slurp = runWasm(
        `native cwd (${variant.label}) multi-file -s`,
        ["-s", "-c", "map(.id)", "a.json", "b.json"],
        common,
      );
      assert.equal(slurp.status, 0, slurp.stderr);
      assert.equal(slurp.stdout, "[1,2]\n", variant.label);

      const filter = runWasm(`native cwd (${variant.label}) -f`, ["-r", "-f", "filter.jq"], {
        ...common,
        stdin: '"world"',
      });
      assert.equal(filter.status, 0, filter.stderr);
      assert.equal(filter.stdout, "<world>\n", variant.label);

      const mod = runWasm(
        `native cwd (${variant.label}) -L mods`,
        ["-n", "-L", "mods", 'include "helper"; 21 | twice'],
        common,
      );
      assert.equal(mod.status, 0, mod.stderr);
      assert.equal(mod.stdout, "42\n", variant.label);

      const fileArgs = runWasm(
        `native cwd (${variant.label}) --rawfile/--slurpfile`,
        [
          "-n",
          "-c",
          "--rawfile",
          "txt",
          "raw.txt",
          "--slurpfile",
          "items",
          "a.json",
          "{txt: $txt, first: $items[0].name}",
        ],
        common,
      );
      assert.equal(fileArgs.status, 0, fileArgs.stderr);
      assert.equal(fileArgs.stdout, '{"txt":"sub-raw-value","first":"sub-alpha"}\n', variant.label);

      const pwdCheck = runWasm(
        `native cwd (${variant.label}) env.PWD untouched`,
        ["-n", "-c", "env.PWD"],
        common,
      );
      assert.equal(pwdCheck.status, 0, pwdCheck.stderr);
      assert.equal(pwdCheck.stdout, variant.expectedPwd, variant.label);
    }
    return variants.length * 5;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function verifyBoundedDepthHandling() {
  const limit = jqWasiDepthLimit;
  const boundedCases: readonly {
    readonly label: string;
    readonly args: readonly string[];
    readonly stdin: string;
    readonly expectedExit: number;
    readonly expectedStdout?: string;
    readonly expectedStderrMatch?: RegExp;
  }[] = [
    {
      label: "parse+print at depth N-1 succeeds",
      args: [
        "-n",
        "-c",
        `reduce range(${limit - 1}) as $_ ([]; [.]) | tojson | fromjson | flatten`,
      ],
      stdin: "",
      expectedExit: 0,
      expectedStdout: "[]\n",
    },
    {
      label: "fromjson at depth N hits MAX_PARSING_DEPTH without skipping",
      args: [
        "-n",
        "-c",
        `reduce range(${limit}) as $_ ([]; [.]) | tojson | try (fromjson) catch . | (contains("<skipped: too deep>") | not) and contains("Exceeds depth limit for parsing")`,
      ],
      stdin: "",
      expectedExit: 0,
      expectedStdout: "true\n",
    },
    {
      label: "tojson at depth N+1 hits MAX_PRINT_DEPTH",
      args: [
        "-n",
        "-c",
        `reduce range(${limit + 1}) as $_ ([]; [.]) | tojson | contains("<skipped: too deep>")`,
      ],
      stdin: "",
      expectedExit: 0,
      expectedStdout: "true\n",
    },
    {
      label: "raw deep JSON stdin at N+1 fails cleanly",
      args: ["."],
      stdin: `${"[".repeat(limit + 1)}${"]".repeat(limit + 1)}`,
      expectedExit: 5,
      expectedStderrMatch: /Exceeds depth limit for parsing/,
    },
    {
      label: "raw hostile JSON stdin at 10001 fails cleanly without Wasm trap",
      args: ["."],
      stdin: `${"[".repeat(10_001)}${"]".repeat(10_001)}`,
      expectedExit: 5,
      expectedStderrMatch: /Exceeds depth limit for parsing/,
    },
    {
      label: "setpath succeeds at N",
      args: ["-n", "-c", `setpath([range(${limit}) | 0]; 0) | flatten`],
      stdin: "",
      expectedExit: 0,
      expectedStdout: "[0]\n",
    },
    {
      label: "setpath rejects N+1",
      args: ["-n", "-r", `try setpath([range(${limit + 1}) | 0]; 0) catch .`],
      stdin: "",
      expectedExit: 0,
      expectedStdout: "Path too deep\n",
    },
    {
      label: "getpath succeeds at N",
      args: ["-n", "-c", `getpath([range(${limit}) | 0])`],
      stdin: "",
      expectedExit: 0,
      expectedStdout: "null\n",
    },
    {
      label: "getpath rejects N+1",
      args: ["-n", "-r", `try getpath([range(${limit + 1}) | 0]) catch .`],
      stdin: "",
      expectedExit: 0,
      expectedStdout: "Path too deep\n",
    },
    {
      label: "delpaths succeeds at N",
      args: ["-n", "-c", `delpaths([[range(${limit}) | 0]])`],
      stdin: "",
      expectedExit: 0,
      expectedStdout: "null\n",
    },
    {
      label: "delpaths rejects N+1",
      args: ["-n", "-r", `try delpaths([[range(${limit + 1}) | 0]]) catch .`],
      stdin: "",
      expectedExit: 0,
      expectedStdout: "Path too deep\n",
    },
    {
      label: "contains succeeds at N",
      args: ["-n", "-c", `reduce range(${limit}) as $_ ([]; [.]) | contains([[]])`],
      stdin: "",
      expectedExit: 0,
      expectedStdout: "true\n",
    },
    {
      label: "contains rejects N+1",
      args: [
        "-n",
        "-r",
        `try (reduce range(${limit + 1}) as $_ ([]; [.]) as $x | $x | contains($x)) catch .`,
      ],
      stdin: "",
      expectedExit: 0,
      expectedStdout: "Containment check too deep\n",
    },
    {
      label: "object merge succeeds at N",
      args: ["-n", "-c", `reduce range(${limit}) as $_ ({}; {a: .}) as $x | $x * $x | length`],
      stdin: "",
      expectedExit: 0,
      expectedStdout: "1\n",
    },
    {
      label: "object merge rejects N+1",
      args: [
        "-n",
        "-r",
        `try (reduce range(${limit + 1}) as $_ ({}; {a: .}) as $x | $x * $x) catch .`,
      ],
      stdin: "",
      expectedExit: 0,
      expectedStdout: "Object merge too deep\n",
    },
    {
      label: "equality rejects N+1",
      args: [
        "-n",
        "-r",
        `try ((reduce range(${limit + 1}) as $_ ([]; [.])) as $x | (reduce range(${limit + 1}) as $_ ([]; [.])) as $y | $x == $y) catch .`,
      ],
      stdin: "",
      expectedExit: 0,
      expectedStdout: "Equality check too deep\n",
    },
    {
      label: "sort array rejects N+1",
      args: [
        "-n",
        "-r",
        `try ((reduce range(${limit + 1}) as $_ ([]; [.])) as $x | [$x, $x] | sort) catch .`,
      ],
      stdin: "",
      expectedExit: 0,
      expectedStdout: "Comparison too deep\n",
    },
    {
      label: "unique object rejects N+1",
      args: [
        "-n",
        "-r",
        `try ((reduce range(${limit + 1}) as $_ ({}; {a: .})) as $x | [$x, $x] | unique) catch .`,
      ],
      stdin: "",
      expectedExit: 0,
      expectedStdout: "Comparison too deep\n",
    },
    {
      label: "hostile depth 10001 setpath rejects cleanly without Wasm trap",
      args: ["-n", "-r", "try setpath([range(10001) | 0]; 0) catch ."],
      stdin: "",
      expectedExit: 0,
      expectedStdout: "Path too deep\n",
    },
  ];

  for (const check of boundedCases) {
    const result = runWasm(check.label, check.args, { stdin: check.stdin });
    assert.equal(result.status, check.expectedExit, `${check.label}: ${result.stderr}`);
    if (check.expectedStdout !== undefined) {
      assert.equal(result.stdout, check.expectedStdout, check.label);
    }
    if (check.expectedStderrMatch !== undefined) {
      assert.match(result.stderr, check.expectedStderrMatch, check.label);
    }
  }
  return boundedCases.length;
}

assert.ok(existsSync(guest), "Build dist/jq.wasm first");
assert.ok(existsSync(testsRoot), "Prepare verified jq upstream sources first");

verifyBuildConfiguration();

const summaries = [
  `onig.test: ${runUpstreamSuite("onig.test")}`,
  `manonig.test: ${runUpstreamSuite("manonig.test")}`,
  `man.test: ${runUpstreamSuite("man.test", { jqArgs: ["-L", "/tests/modules"], env: { PAGER: "less" } })}`,
  `base64.test: ${runUpstreamSuite("base64.test")}`,
  `uri.test: ${runUpstreamSuite("uri.test")}`,
  `optional.test: ${runUpstreamSuite("optional.test")}`,
  `jq.test (--take ${upstreamJqGeneralTestCount}): ${runUpstreamSuite("jq.test", { jqArgs: ["-L", "/tests/modules"], suiteArgs: ["--take", String(upstreamJqGeneralTestCount)] })}`,
];

const boundedCount = verifyBoundedDepthHandling();
const cwdCount = verifyNativeNonRootCwd();
console.log(
  `Upstream jq 1.8.2 WASI suites passed (${summaries.join("; ")}) + ${boundedCount} bounded-depth checks (limit ${jqWasiDepthLimit}) + ${cwdCount} native non-root cwd checks`,
);
