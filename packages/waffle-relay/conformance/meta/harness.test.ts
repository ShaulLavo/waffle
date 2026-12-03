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

test("a cleanup throwing a value String() cannot convert is reported, and teardown continues", () => {
  const ran = marker();
  try {
    const { status, all, output } = control("unprintable-throw", { CONTROL_MARKER: ran.path });
    expect(status).not.toBe(0);
    expect(outcomes(all)).toEqual([["control.unprintable-throw", "fail"]]);
    expect(output).toContain("rejected with object [object Object]");
    expect(ran.read()).toBe("ran");
  } finally {
    ran.remove();
  }
}, 150_000);

test("a row that hits its hang cap ends the run: no later row starts, nothing is left", () => {
  const ran = marker();
  try {
    const { status, all, left, output } = control("late-resume", { CONTROL_MARKER: ran.path });
    expect(status).toBe(1);
    expect(outcomes(all)).toEqual([["control.late-first", "fail"]]);
    expect(output).toContain("FATAL row control.late-first hit its 500 ms hang cap");
    expect(left).toEqual([]);
  } finally {
    ran.remove();
  }
}, 150_000);

test("cleanup registered during teardown by a returned body ends the run, and still runs", () => {
  const ran = marker();
  try {
    const { status, all, output } = control("resume-during-teardown", { CONTROL_MARKER: ran.path });
    expect(status).toBe(1);
    expect(outcomes(all)).toEqual([["control.resume-during-teardown", "fail"]]);
    expect(output).toContain(
      "FATAL row control.resume-during-teardown: cleanup registered after the row ended",
    );
    expect(ran.read()).toBe("ran");
  } finally {
    ran.remove();
  }
}, 150_000);

test("a late arrival after a row's result ends the run; the active row fails and its cleanup runs", () => {
  const ran = marker();
  try {
    const { status, all, left, output } = control("late-after-result", {
      CONTROL_MARKER: ran.path,
    });
    expect(status).toBe(1);
    // No pass follows the late arrival: the row running when it landed is recorded as failed.
    expect(outcomes(all)).toEqual([
      ["control.after-first", "pass"],
      ["control.after-next", "fail"],
    ]);
    expect(all[1].fatal).toBe("row control.after-first: target created after the row ended");
    expect(ran.read()).toBe("ran");
    expect(output).not.toContain("Unhandled");
    expect(left).toEqual([]);
  } finally {
    ran.remove();
  }
}, 150_000);

for (const [name, first, reason] of [
  ["stalled-cleanup", "control.stall-first", "a cleanup did not settle within 1000 ms"],
  ["stalled-timeout", "control.stall-timeout", "hit its 25 ms hang cap"],
] as const)
  test(`${name}: a cleanup that never settles ends the run in bounded time; no next row`, () => {
    const started = marker();
    try {
      const begun = performance.now();
      const { status, all, output } = control(name, {
        CONTROL_MARKER: started.path,
        CONFORMANCE_CLEANUP_MS: "1000",
      });
      expect(status).toBe(1);
      expect(outcomes(all)).toEqual([[first, "fail"]]);
      expect(output).toContain(`FATAL row ${first}`);
      expect(output).toContain(reason);
      // The next row never started, and the watchdog (10 s) bounds the exit.
      expect(started.read()).toBeUndefined();
      expect(performance.now() - begun).toBeLessThan(30_000);
    } finally {
      started.remove();
    }
  }, 150_000);
