// The row harness enforces its own rules: a row that leaves a server running, hangs past its cap
// or records no carrier fails, and teardown still stops its server and removes its scratch.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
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

/** A marker file a control's cleanup writes, and its removal. */
function marker() {
  const path = join(mkdtempSync(join(scratchRoot(), "relay-conformance-marker-")), "marker");
  return {
    path,
    read: () => (existsSync(path) ? readFileSync(path, "utf8") : undefined),
    remove: () => rmSync(join(path, ".."), { recursive: true, force: true }),
  };
}

const outcomes = (all: { row: string; outcome: string }[]) =>
  all.map((entry) => [entry.row, entry.outcome]);

test("a cleanup that throws synchronously fails the row, and the rest of teardown still runs", () => {
  const ran = marker();
  try {
    const { status, all, output } = control("sync-throw-teardown", { CONTROL_MARKER: ran.path });
    expect(status).not.toBe(0);
    expect(outcomes(all)).toEqual([["control.sync-throw-teardown", "fail"]]);
    expect(output).toContain("rejected with boolean false");
    expect(ran.read()).toBe("ran");
  } finally {
    ran.remove();
  }
}, 150_000);

test("a row that hits its hang cap ends the run: no later row passes, nothing is left", () => {
  const ran = marker();
  try {
    const { status, all, left, output } = control("late-resume", { CONTROL_MARKER: ran.path });
    expect(status).not.toBe(0);
    expect(outcomes(all)).toEqual([["control.late-first", "fail"]]);
    expect(output).toContain("conformance run aborted: row control.late-first hit its 500 ms");
    expect(left).toEqual([]);
  } finally {
    ran.remove();
  }
}, 150_000);

test("cleanup registered during teardown by a returned body fails its row", () => {
  const ran = marker();
  try {
    const { status, all, output } = control("resume-during-teardown", { CONTROL_MARKER: ran.path });
    expect(status).not.toBe(0);
    expect(outcomes(all)).toEqual([["control.resume-during-teardown", "fail"]]);
    expect(output).toContain("cleanup registered after the row ended");
    // The late cleanup still ran.
    expect(ran.read()).toBe("ran");
  } finally {
    ran.remove();
  }
}, 150_000);

test("a creation after a row's result was published ends the run without unhandled errors", () => {
  const { status, all, left, output } = control("resume-after-publish");
  expect(status).not.toBe(0);
  // The first row's pass is followed by its failure, and the next row never passes.
  expect(outcomes(all)).toEqual([
    ["control.after-first", "pass"],
    ["control.after-first", "fail"],
  ]);
  expect(all[1].late).toBe("socket created after the row ended");
  expect(output).toContain("conformance run aborted: row control.after-first");
  expect(output).not.toContain("Unhandled");
  expect(left).toEqual([]);
}, 150_000);
