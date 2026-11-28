import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { verifyWasiGuest } from "../../../tools/program-build-tools.ts";
import { verifyNativeClearOracle } from "./build-clear.ts";

const guest = resolve(import.meta.dirname, "../dist/clear.wasm");
const releaseGuest = resolve(
  import.meta.dirname,
  "../../../.build/coreutils/wasm32-wasip1/release/clear.wasm",
);
verifyWasiGuest(releaseGuest);
const oracle = verifyNativeClearOracle();

function runWasi(args: readonly string[], term?: string) {
  const parameters = ["run"].concat(
    term === undefined ? [] : ["--env", `TERM=${term}`],
    [guest],
    args,
  );
  const result = spawnSync("wasmtime", parameters, {
    env: { PATH: process.env.PATH },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.signal, null);
  return result;
}

function runOracle(args: readonly string[], term?: string) {
  const env: NodeJS.ProcessEnv = { TERMINFO: oracle.terminfo };
  if (term !== undefined) env.TERM = term;
  const result = spawnSync(oracle.clear, Array.from(args), {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.signal, null);
  return result;
}

test("clear matches pinned native ncurses 6.6 across fallbacks, flags, and invalid terminals", () => {
  const cases: Array<[string[], string | undefined]> = [
    [[], "xterm"],
    [["-x"], "xterm"],
    [["-xx"], "xterm"],
    [["--"], "xterm"],
    [[], "xterm-256color"],
    [["-x"], "xterm-256color"],
    [[], "ghostty"],
    [["-x"], "ghostty"],
    [[], "vt100"],
    [[], "ansi"],
    [[], "screen"],
    [[], "tmux-256color"],
    [["-x"], "tmux-256color"],
    [[], "dumb"],
    [["-T", "xterm"], undefined],
    [["-Txterm"], undefined],
    [["-xT", "xterm"], undefined],
    [["-T", "dumb", "-T", "xterm"], undefined],
    [["-V"], undefined],
    [[], undefined],
    [[], ""],
    [[], "waffle-no-such-terminal"],
    [["-T"], "xterm"],
    [["-bad"], "xterm"],
    [["--", "file"], "xterm"],
  ];
  for (const [args, term] of cases) {
    const actual = runWasi(args, term);
    const expected = runOracle(args, term);
    assert.equal(actual.status, expected.status, `${term} ${args.join(" ")}`);
    assert.deepEqual(actual.stdout, expected.stdout, `${term} ${args.join(" ")}`);
    assert.equal(
      actual.stderr.length > 0,
      expected.stderr.length > 0,
      `stderr presence for ${term} ${args.join(" ")}`,
    );
  }
});

test("clear xterm-ghostty alias matches upstream ghostty", () => {
  for (const args of [[], ["-x"]]) {
    const actual = runWasi(args, "xterm-ghostty");
    const expected = runOracle(args, "ghostty");
    assert.equal(actual.status, 0);
    assert.deepEqual(actual.stdout, expected.stdout);
    assert.equal(actual.stderr.length, 0);
  }
});

test("clear reports a WASI stdout write failure on /dev/full", () => {
  const sink = openSync("/dev/full", "w");
  try {
    const result = spawnSync("wasmtime", ["run", "--env", "TERM=xterm", guest], {
      stdio: ["ignore", sink, "pipe"],
      env: { PATH: process.env.PATH },
      timeout: 10_000,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 1);
    assert.match(result.stderr.toString(), /clear(?:\.wasm)?: write failed:/);
  } finally {
    closeSync(sink);
  }
});
