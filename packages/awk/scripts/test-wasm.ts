import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { awkCases, unsupportedCases, type AwkCase } from "../tests/awk-cases.ts";
import { runEvaluator } from "../tests/evaluator-command.ts";
import { readOracle } from "../tests/record-awk-oracle.ts";
import { scratchRoot } from "./build-config.ts";

const guest = resolve(import.meta.dirname, "../dist/awk.wasm");
const commandHarness = resolve(import.meta.dirname, "../../../tools/program-wasi-command.ts");
const oracle = readOracle();

interface RunOptions {
  readonly timeout?: number;
  readonly env?: Readonly<Record<string, string>>;
  readonly rootFiles?: Readonly<Record<string, string>>;
}

function writeTree(base: string, files: Readonly<Record<string, string>>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(resolve(base, name)), { recursive: true });
    writeFileSync(resolve(base, name), text);
  }
}

function execute(fixture: AwkCase, options: RunOptions = {}) {
  const root = mkdtempSync(resolve(scratchRoot(), "waffle-awk-harness-"));
  const cwd = fixture.cwd ?? "/awk-work";
  const workDir = resolve(root, cwd.slice(1));
  try {
    mkdirSync(workDir, { recursive: true });
    if (options.rootFiles) writeTree(root, options.rootFiles);
    if (fixture.files) writeTree(workDir, fixture.files);
    const envArgs = Object.entries({
      LC_ALL: "C.UTF-8",
      AWK_FIXTURE: "from-environment",
      ...options.env,
    }).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
    const result = runEvaluator(
      {
        name: fixture.name,
        executable: process.execPath,
        args: [
          "--disable-warning=ExperimentalWarning",
          commandHarness,
          "--cwd",
          cwd,
          "--argv0",
          "awk",
          "--dir",
          `/=${root}`,
        ].concat(envArgs, ["--", guest], fixture.args),
        input: fixture.stdin ?? "",
      },
      options.timeout ?? 15_000,
    );
    assert.equal(result.signal, null, fixture.name);
    const files = Object.fromEntries(
      (fixture.outputFiles ?? []).map((name) => [
        name,
        readFileSync(resolve(workDir, name), "utf8"),
      ]),
    );
    const rootOutExists = existsSync(resolve(root, "out.txt"));
    return {
      exit: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      files,
      rootOutExists,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

for (const fixture of awkCases) {
  const result = execute(fixture);
  assert.deepEqual(
    { exit: result.exit, stdout: result.stdout, stderr: result.stderr, files: result.files },
    oracle[fixture.name],
    fixture.name,
  );
}

for (const fixture of unsupportedCases) {
  const result = execute({ name: fixture.name, args: [fixture.program] });
  assert.equal(result.exit, 2, fixture.name);
  assert.equal(result.stdout, "", fixture.name);
  assert.ok(result.stderr.includes(fixture.diagnostic), fixture.name);
}

const cwdScenarios: readonly {
  readonly label: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly expectedPwd: string;
}[] = [
  {
    label: "non-root relative I/O with PWD absent",
    cwd: "/awk-cwd/nested",
    env: {},
    expectedPwd: "<absent>",
  },
  {
    label: "non-root relative I/O with forged PWD=/",
    cwd: "/awk-cwd/nested",
    env: { PWD: "/" },
    expectedPwd: "/",
  },
  {
    label: "UTF-8 non-root relative I/O with forged PWD=/absent",
    cwd: "/awk-cwd/café",
    env: { PWD: "/absent" },
    expectedPwd: "/absent",
  },
];

for (const scenario of cwdScenarios) {
  const result = execute(
    {
      name: scenario.label,
      cwd: scenario.cwd,
      args: ["-f", "prog.awk", "input.txt"],
      files: {
        "prog.awk":
          '{ print $0 "|" ("PWD" in ENVIRON ? ENVIRON["PWD"] : "<absent>"); print $0 > "out.txt" }\n',
        "input.txt": "nested-value\n",
      },
      outputFiles: ["out.txt"],
    },
    {
      env: scenario.env,
      rootFiles: {
        "prog.awk": '{ print "WRONG-SCRIPT" }\n',
        "input.txt": "wrong-root-value\n",
      },
    },
  );
  assert.equal(result.exit, 0, `${scenario.label}: ${result.stderr}`);
  assert.equal(result.stderr, "", scenario.label);
  assert.equal(result.stdout, `nested-value|${scenario.expectedPwd}\n`, scenario.label);
  assert.equal(result.files["out.txt"], "nested-value\n", scenario.label);
  assert.equal(result.rootOutExists, false, `${scenario.label}: must not write into /`);
}

assert.throws(
  () =>
    execute(
      { name: "real awk infinite loop deadline", args: ["BEGIN { for (;;) {} }"] },
      { timeout: 500 },
    ),
  /deadline|timed out|ETIMEDOUT/,
);
console.log(
  `${awkCases.length} exact native-versus-Wasm cases, ${unsupportedCases.length} explicit capability refusals, ${cwdScenarios.length} non-root cwd checks, and a real infinite-loop deadline passed`,
);
