// The row harness enforces its own rules: a row that leaves a server running, hangs past its cap
// or records no carrier fails, and teardown still stops its server and removes its scratch.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { scratchRoot } from "../launcher.ts";

const fixture = new URL("../fixtures/harness-controls.fixture.ts", import.meta.url).pathname;

function control(name: string) {
  const scratch = mkdtempSync(join(scratchRoot(), "relay-conformance-meta-"));
  try {
    const results = join(scratch, "results.jsonl");
    const child = spawnSync("bun", ["test", fixture], {
      env: {
        ...process.env,
        CONFORMANCE_CONTROL: name,
        CONFORMANCE_RESULTS: results,
        CONFORMANCE_SCRATCH_ROOT: scratch,
      },
      encoding: "utf8",
      timeout: 120_000,
    });
    const [result] = readFileSync(results, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const left = readdirSync(scratch).filter((entry) => entry !== "results.jsonl");
    return { status: child.status, result, left };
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
