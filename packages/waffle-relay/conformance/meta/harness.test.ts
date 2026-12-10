import { fileURLToPath } from "node:url";
// The row harness enforces its own rules. A row that leaves a server running, throws or records
// no carrier fails. Every anomaly (a hang, a cleanup that fails or stalls, anything created or
// registered after its row ended) writes FATAL and the active row's failure, exits 1 and starts no
// further row; conformance/run.ts then leaves no server, process or scratch behind.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scratchRoot } from "../launcher.ts";

const wrapper = fileURLToPath(new URL("../run.ts", import.meta.url));
const fixture = fileURLToPath(new URL("../fixtures/harness-controls.fixture.ts", import.meta.url));
const stub = fileURLToPath(new URL("../fixtures/server-stub.ts", import.meta.url));
const stubRoot = mkdtempSync(join(scratchRoot(), "relay-conformance-stub-"));
afterAll(() => rmSync(stubRoot, { recursive: true, force: true }));
const stubBinary = join(stubRoot, "server");
writeFileSync(stubBinary, `#!/bin/sh\nexec "${process.execPath}" --no-env-file "${stub}" "$@"\n`, {
  mode: 0o755,
});

interface Result {
  readonly row: string;
  readonly outcome: string;
  readonly fatal?: string;
  readonly evidence?: { pid?: number };
}

/** Runs one control through the wrapper, as the suite runs. */
function control(name: string, env: Record<string, string> = {}, cwd?: string) {
  const scratch = mkdtempSync(join(scratchRoot(), "relay-conformance-meta-"));
  const results = join(scratch, "results.jsonl");
  const marker = join(scratch, "marker");
  const { WAFFLE_RELAY_SERVER_IMAGE: _image, ...inherited } = process.env;
  try {
    const child = spawnSync(
      "bun",
      ["--no-env-file", wrapper, "--no-build", "--", "bun", "--no-env-file", "test", fixture],
      {
        cwd,
        env: {
          ...inherited,
          WAFFLE_RELAY_SERVER_BIN: stubBinary,
          CONFORMANCE_CONTROL: name,
          CONFORMANCE_RESULTS: results,
          CONFORMANCE_SCRATCH_ROOT: scratch,
          CONTROL_MARKER: marker,
          ...env,
        },
        encoding: "utf8",
        timeout: 120_000,
      },
    );
    const all: Result[] = existsSync(results)
      ? readFileSync(results, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
    const read = existsSync(marker) ? readFileSync(marker, "utf8") : undefined;
    const left = readdirSync(scratch).filter(
      (entry) => entry !== "results.jsonl" && entry !== "marker",
    );
    return { status: child.status, all, marker: read, left, output: child.stderr };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const outcomes = (all: readonly Result[]) => all.map((entry) => [entry.row, entry.outcome]);

/** A killed orphan is reaped by its new parent shortly after; a zombie counts as gone. */
function gone(pid: number): boolean {
  const deadline = Date.now() + 10_000;
  for (;;) {
    let state: string | undefined;
    try {
      state = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.[0];
    } catch {
      return true;
    }
    if (state === "Z") return true;
    if (Date.now() > deadline) return false;
    Bun.sleepSync(50);
  }
}

test("a row that leaves its server running fails, and teardown stops it", () => {
  const { status, all, left } = control("leaked-server");
  expect(status).toBe(1);
  expect(outcomes(all)).toEqual([["control.leaked-server", "fail"]]);
  expect(gone(all[0]!.evidence!.pid!)).toBe(true);
  expect(left).toEqual([]);
}, 150_000);

test("a fatal while a relay and its scratch exist: the wrapper leaves neither behind", () => {
  const { status, all, marker, left, output } = control("fatal-with-relay");
  expect(status).toBe(1);
  expect(outcomes(all)).toEqual([["control.fatal-with-relay", "fail"]]);
  expect(output).toContain("FATAL control: anomaly with a live relay");
  expect(gone(Number(marker))).toBe(true);
  // The relay's scratch lived under the wrapper's run root, which is gone.
  expect(left).toEqual([]);
}, 150_000);

test("a passing row whose result cannot be written fails the run", () => {
  // A directory: every append fails.
  const { status, all, output } = control("passing", { CONFORMANCE_RESULTS: import.meta.dir });
  expect(status).toBe(1);
  expect(all).toEqual([]);
  expect(output).toContain("row control.passing: result not written");
}, 150_000);

test("evidence JSON cannot serialize fails the row, and its record says so", () => {
  const { status, all, output } = control("bigint-evidence");
  expect(status).toBe(1);
  expect(outcomes(all)).toEqual([["control.bigint-evidence", "fail"]]);
  expect(output).toContain("row control.bigint-evidence: evidence is not serializable");
}, 150_000);

for (const name of ["no-carrier", "falsy-throw"])
  test(`a row that ${name === "no-carrier" ? "records no carrier" : "throws false"} fails`, () => {
    const { status, all, output } = control(name);
    expect(status).toBe(1);
    expect(outcomes(all)).toEqual([[`control.${name}`, "fail"]]);
    if (name === "falsy-throw") expect(output).toContain("rejected with boolean false");
  }, 150_000);

for (const [value, shown] of [
  ["falsy", "rejected with undefined undefined"],
  ["null-prototype", "[object Object]"],
  ["throwing-tostring", "[object Object]"],
  ["revoked-proxy", "[unprintable value]"],
  ["throwing-message", "[object Error]"],
] as const)
  test(`a cleanup throwing a ${value} value still gives a FATAL line, a failed row and exit 1`, () => {
    const { status, all, output } = control("cleanup-throws", { CONTROL_VALUE: value });
    expect(status).toBe(1);
    expect(outcomes(all)).toEqual([["control.cleanup-throws", "fail"]]);
    expect(output).toContain("FATAL row control.cleanup-throws: a cleanup failed: ");
    expect(all[0]!.fatal).toContain(shown);
  }, 150_000);

for (const [name, rows, reason] of [
  ["late-resume", ["control.late-first"], "row control.late-first hit its 500 ms hang cap"],
  [
    "resume-during-teardown",
    ["control.resume-during-teardown"],
    "row control.resume-during-teardown: cleanup registered after the row ended",
  ],
  [
    "late-after-result",
    ["control.after-first", "control.after-next"],
    "row control.after-first: target created after the row ended",
  ],
  [
    "late-in-serialization",
    ["control.serialize-late"],
    "row control.serialize-late: cleanup registered after the row ended",
  ],
  [
    "stalled-cleanup",
    ["control.stall-first"],
    "row control.stall-first: a cleanup did not settle within 1000 ms",
  ],
  [
    "stalled-timeout",
    ["control.stall-timeout"],
    "row control.stall-timeout hit its 25 ms hang cap",
  ],
] as const)
  test(`${name}: FATAL, exit 1, no pass after it, and no later row starts`, () => {
    const { status, all, marker, left, output } = control(name, { CONFORMANCE_CLEANUP_MS: "1000" });
    expect(status).toBe(1);
    expect(output).toContain(`FATAL ${reason}`);
    // Only the first row may pass, and only before the anomaly; the row it hit fails.
    const expected = rows.map((row, index) => [row, index < rows.length - 1 ? "pass" : "fail"]);
    expect(outcomes(all)).toEqual(expected);
    expect(all.at(-1)!.fatal).toBe(reason);
    expect(marker).toBeUndefined();
    expect(left).toEqual([]);
  }, 150_000);

test("a row past its hang cap names the harness wait it was blocked on", () => {
  const { status, all, left, output } = control("named-wait");
  expect(status).toBe(1);
  expect(outcomes(all)).toEqual([["control.named-wait", "fail"]]);
  const reason =
    /row control\.named-wait hit its 500 ms hang cap; waiting on target\.waitAccepted \(\d+ ms\)/;
  expect(output).toMatch(new RegExp(`FATAL ${reason.source}`));
  expect(all[0]!.fatal).toMatch(reason);
  expect(left).toEqual([]);
}, 150_000);

test("a .env image setting never interferes with the stubbed live-relay control", () => {
  const dotenvDir = mkdtempSync(join(scratchRoot(), "relay-harness-dotenv-"));
  try {
    writeFileSync(
      join(dotenvDir, ".env"),
      "WAFFLE_RELAY_SERVER_IMAGE=ghcr.io/example/relay:dotenv\n",
    );
    const { status, all, marker, left, output } = control("fatal-with-relay", {}, dotenvDir);
    expect(status).toBe(1);
    expect(outcomes(all)).toEqual([["control.fatal-with-relay", "fail"]]);
    expect(output).toContain("FATAL control: anomaly with a live relay");
    expect(gone(Number(marker))).toBe(true);
    expect(left).toEqual([]);
  } finally {
    rmSync(dotenvDir, { recursive: true, force: true });
  }
}, 150_000);
