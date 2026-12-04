import { expect, test } from "bun:test";
import { join } from "node:path";

const tooling = join(import.meta.dir, "..", "tooling");

function report(fixture: string) {
  const run = Bun.spawnSync(
    ["bun", join(tooling, "test-stall-reporter.ts"), `./tooling/fixtures/${fixture}`],
    { env: { ...process.env, WAFFLE_TEST_STALL_SECONDS: "2" }, stdout: "pipe", stderr: "pipe" },
  );
  return { code: run.exitCode, output: run.stdout.toString() + run.stderr.toString() };
}

test("a test run that blocks forever fails with the file in flight and its thread stacks", () => {
  const { code, output } = report("stall-hang.fixture.ts");
  expect(code).toBe(1);
  expect(output).toContain("[test-stall] no test started or ended for 2 s.");
  expect(output).toMatch(
    /pid \d+: a test is in flight in tooling\/fixtures\/stall-hang\.fixture\.ts/,
  );
  expect(output).toMatch(/\[test-stall\] threads of pid \d+: \S*bun test /);
  expect(output).toMatch(/\n {2}\d+ .+ state=\w wchan=/);
}, 60_000);

test("a test run that keeps making progress passes through with its exit code", () => {
  const { code, output } = report("stall-pass.fixture.ts");
  expect(code).toBe(0);
  expect(output).toContain("1 pass");
  expect(output).not.toContain("[test-stall]");
}, 60_000);
