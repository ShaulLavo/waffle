// The row harness enforces its own rules: a row that leaves a server running, hangs past its cap
// or records no carrier fails, and teardown still stops its server and removes its scratch.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { scratchRoot } from "../launcher.ts";

const fixture = new URL("../fixtures/harness-controls.fixture.ts", import.meta.url).pathname;

function control(name: string, env: Record<string, string> = {}) {
  const scratch = mkdtempSync(join(scratchRoot(), "relay-conformance-meta-"));
  try {
    const results = join(scratch, "results.jsonl");
    const child = spawnSync("bun", ["test", fixture], {
      env: {
        ...process.env,
        CONFORMANCE_CONTROL: name,
        CONFORMANCE_RESULTS: results,
        CONFORMANCE_SCRATCH_ROOT: scratch,
        ...env,
      },
      encoding: "utf8",
      timeout: 120_000,
    });
    const all = readFileSync(results, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const left = readdirSync(scratch).filter((entry) => entry !== "results.jsonl");
    return { status: child.status, result: all[0], all, left, output: child.stderr };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

for (const name of ["leaked-server", "hung"])
  test(`a row that ${name === "hung" ? "hangs" : "leaves its server running"} fails and is torn down`, () => {
    const { status, result, left } = control(name);
    expect(status).not.toBe(0);
    expect(result.outcome).toBe("fail");
    expect(typeof result.evidence.pid).toBe("number");
    expect(alive(result.evidence.pid)).toBe(false);
    expect(left).toEqual([]);
  }, 150_000);

test("a row that records no carrier fails", () => {
  const { status, result } = control("no-carrier");
  expect(status).not.toBe(0);
  expect(result.outcome).toBe("fail");
}, 150_000);

for (const name of ["falsy-throw", "falsy-teardown"])
  test(`a row whose ${name === "falsy-throw" ? "body throws" : "cleanup rejects with"} a falsy value fails`, () => {
    const { status, result, output } = control(name);
    expect(status).not.toBe(0);
    expect(result.outcome).toBe("fail");
    expect(output).toContain("rejected with");
  }, 150_000);

test("cleanup and servers from a body that resumes after its deadline belong to its own row", () => {
  const marker = join(mkdtempSync(join(scratchRoot(), "relay-conformance-marker-")), "marker");
  try {
    const { status, all, left } = control("late-resume", { CONTROL_MARKER: marker });
    expect(status).not.toBe(0);
    const outcomes = all.map((entry: { row: string; outcome: string; late?: string }) => [
      entry.row,
      entry.outcome,
      entry.late ?? null,
    ]);
    // The first row fails at its deadline and again for each late creation; the next row passes.
    expect(outcomes).toContainEqual(["control.late-first", "fail", null]);
    expect(outcomes).toContainEqual([
      "control.late-first",
      "fail",
      "cleanup registered after the row ended",
    ]);
    expect(outcomes).toContainEqual([
      "control.late-first",
      "fail",
      "server created after the row ended",
    ]);
    expect(outcomes).toContainEqual(["control.late-next", "pass", null]);
    // The late cleanup ran at once, and the late server was stopped with its scratch.
    expect(readFileSync(marker, "utf8")).toBe("ran");
    expect(left).toEqual([]);
  } finally {
    rmSync(join(marker, ".."), { recursive: true, force: true });
  }
}, 150_000);
