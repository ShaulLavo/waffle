import assert from "node:assert/strict";
import { test } from "node:test";
import { runEvaluator } from "./evaluator-command.ts";

test("evaluator preserves completed output", () => {
  const result = runEvaluator({
    name: "completed deadline control",
    executable: process.execPath,
    args: ["-e", "process.stdout.write('complete\\n')"],
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "complete\n");
});

test("evaluator preserves output when the child exits without reading stdin", () => {
  const result = runEvaluator({
    name: "early stdin close",
    executable: process.execPath,
    args: [
      "-e",
      `
        const { closeSync, writeSync } = require("node:fs");
        closeSync(0);
        writeSync(1, "before exit\\n");
        writeSync(2, "diagnostic\\n");
        process.exit(2);
      `,
    ],
    input: "x".repeat(1024 * 1024),
  });
  assert.equal(result.status, 2);
  assert.equal(result.signal, null);
  assert.equal(result.stdout, "before exit\n");
  assert.equal(result.stderr, "diagnostic\n");
});

test("evaluator reports a missing executable", () => {
  assert.throws(
    () => runEvaluator({ name: "missing evaluator", executable: "./missing-evaluator", args: [] }),
    /ENOENT$/,
  );
});

test("evaluator reports exceeding its output limit", () => {
  assert.throws(
    () =>
      runEvaluator({
        name: "excess output",
        executable: process.execPath,
        args: [
          "-e",
          'require("node:fs").closeSync(0); process.stdout.write(Buffer.alloc(5 * 1024 * 1024))',
        ],
        input: "x".repeat(1024 * 1024),
      }),
    /ENOBUFS$/,
  );
});

test("evaluator terminates a nonterminating process at its deadline", () => {
  assert.throws(
    () =>
      runEvaluator(
        {
          name: "nonterminating deadline control",
          executable: process.execPath,
          args: ["-e", "setInterval(() => {}, 1000)"],
        },
        150,
      ),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes("nonterminating deadline control") &&
      error.cause !== null &&
      typeof error.cause === "object" &&
      "code" in error.cause &&
      error.cause.code === "ETIMEDOUT",
  );
});

test("evaluator deadlines are bounded", () => {
  for (const timeoutMs of [0, -1, 15_001, Number.NaN])
    assert.throws(
      () =>
        runEvaluator(
          { name: "invalid deadline", executable: process.execPath, args: ["--version"] },
          timeoutMs,
        ),
      RangeError,
    );
});
