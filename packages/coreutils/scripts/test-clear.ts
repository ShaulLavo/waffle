import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import { verifyWasiGuest } from "../../../tools/program-build-tools.ts";
import { verifyNativeClearOracle } from "./build-clear.ts";
import { verificationOptions } from "./programs.ts";

const runner = resolve(import.meta.dirname, "../../../tools/program-wasi-command.ts");
const guest = resolve(import.meta.dirname, "../dist/clear.wasm");
const releaseGuest = resolve(
  import.meta.dirname,
  "../../../.build/coreutils/wasm32-wasip1/release/clear.wasm",
);
verifyWasiGuest(releaseGuest, verificationOptions("clear"));
const oracle = verifyNativeClearOracle();

function runWasi(
  args: readonly string[],
  term?: string,
  options: {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly preopens?: Readonly<Record<string, string>>;
    readonly stdoutFd?: number;
  } = {},
) {
  const envEntries: string[] = [];
  if (term !== undefined) envEntries.push("--env", `TERM=${term}`);
  for (const [key, value] of Object.entries(options.env ?? {})) {
    envEntries.push("--env", `${key}=${value}`);
  }
  const dirEntries: string[] = [];
  for (const [guestPath, hostPath] of Object.entries(options.preopens ?? {})) {
    dirEntries.push("--dir", `${guestPath}=${hostPath}`);
  }
  const parameters = [
    "--disable-warning=ExperimentalWarning",
    runner,
    "--cwd",
    options.cwd ?? "/",
    "--argv0",
    "clear",
  ].concat(envEntries, dirEntries, ["--", guest], args);
  const result = spawnSync(process.execPath, parameters, {
    env: { PATH: process.env.PATH },
    stdio: ["ignore", options.stdoutFd ?? "pipe", "pipe"],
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
    const result = runWasi([], "xterm", { stdoutFd: sink });
    assert.equal(result.status, 1);
    assert.match(result.stderr.toString(), /clear(?:\.wasm)?: write failed:/);
  } finally {
    closeSync(sink);
  }
});

test("clear resolves relative TERMINFO from launch cwd even when PWD is absent or forged", () => {
  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-clear-cwd-"));
  try {
    const workTi = resolve(scratch, "work/rel-terminfo");
    const decoyTi = resolve(scratch, "decoy/rel-terminfo");
    mkdirSync(workTi, { recursive: true });
    mkdirSync(decoyTi, { recursive: true });
    const workSrc = resolve(scratch, "work.ti");
    const decoySrc = resolve(scratch, "decoy.ti");
    writeFileSync(workSrc, "waffle-native-cwd|work,\n\tclear=\\E[41Z, E3=\\E[42Z,\n");
    writeFileSync(decoySrc, "waffle-native-cwd|decoy,\n\tclear=\\E[71Z, E3=\\E[72Z,\n");
    execFileSync(oracle.tic, ["-o", workTi, "-x", workSrc], { stdio: "pipe", timeout: 10_000 });
    execFileSync(oracle.tic, ["-o", decoyTi, "-x", decoySrc], { stdio: "pipe", timeout: 10_000 });

    const expected = Buffer.from("\x1b[41Z\x1b[42Z");
    const actualAbsent = runWasi([], "waffle-native-cwd", {
      cwd: "/work",
      env: { TERMINFO: "rel-terminfo" },
      preopens: { "/": scratch },
    });
    const actualForged = runWasi([], "waffle-native-cwd", {
      cwd: "/work",
      env: { TERMINFO: "rel-terminfo", PWD: "/decoy" },
      preopens: { "/": scratch },
    });
    for (const actual of [actualAbsent, actualForged]) {
      assert.equal(actual.status, 0, actual.stderr.toString());
      assert.deepEqual(actual.stdout, expected);
      assert.equal(actual.stderr.length, 0);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
