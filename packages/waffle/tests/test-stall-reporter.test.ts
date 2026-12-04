import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const reporter = join(import.meta.dir, "..", "tooling", "test-stall", "reporter.ts");
const linux = process.platform === "linux";
/** Hang caps for a run to end or retire; the run itself takes about a second. */
const SETTLE_MS = 30_000;

const scratches: string[] = [];
afterEach(() => {
  for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A reporter run with its own temporary root and a mark every process it starts inherits. */
function start(fixture: string, stallSeconds: string) {
  const root = mkdtempSync(join(tmpdir(), "stall-reporter-test-"));
  scratches.push(root);
  const temp = join(root, "tmp");
  mkdirSync(temp);
  const mark = `${process.pid}-${crypto.randomUUID()}`;
  const ready = join(root, "ready");
  const run = Bun.spawn(["bun", reporter, `./tooling/fixtures/${fixture}`], {
    env: {
      ...process.env,
      TMPDIR: temp,
      STALL_REPORTER_MARK: mark,
      STALL_READY: ready,
      WAFFLE_TEST_STALL_SECONDS: stallSeconds,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]);
  return {
    run,
    temp,
    ready,
    /** Processes still carrying this run's mark: the reporter, its supervisor, tests, children. */
    marked: () => marked(mark),
    output: async () => (await output).join(""),
  };
}

function marked(mark: string): number[] {
  return readdirSync("/proc")
    .filter(
      (entry) => /^\d+$/.test(entry) && environ(entry).includes(`STALL_REPORTER_MARK=${mark}`),
    )
    .map(Number);
}

function environ(pid: string): string {
  try {
    return readFileSync(`/proc/${pid}/environ`, "latin1");
  } catch {
    return "";
  }
}

async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + SETTLE_MS;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

test("a run that blocks forever fails with the file in flight and its threads", async () => {
  const reported = start("stall-hang.fixture.ts", "1");
  expect(await reported.run.exited).toBe(1);
  const output = await reported.output();
  expect(output).toMatch(/\[test-stall\] no test started or ended for \d+ s\./);
  expect(output).toMatch(
    /pid \d+: a test is in flight in tooling\/fixtures\/stall-hang\.fixture\.ts/,
  );
  expect(output).toContain("[test-stall] stopping the test run.");
  if (!linux) return;
  expect(output).toMatch(/\[test-stall\] threads of pid \d+: \S*bun test /);
  expect(output).toMatch(/\n {2}\d+ .+ state=\w wchan=/);
  expect(reported.marked()).toEqual([]);
  expect(readdirSync(reported.temp)).toEqual([]);
}, 60_000);

test("a run that passes keeps its exit code and retires the children its tests left", async () => {
  const reported = start("stall-pass.fixture.ts", "300");
  expect(await reported.run.exited).toBe(0);
  const output = await reported.output();
  expect(output).toContain("1 pass");
  expect(output).not.toContain("[test-stall]");
  if (!linux) return;
  expect(reported.marked()).toEqual([]);
  expect(readdirSync(reported.temp)).toEqual([]);
}, 60_000);

test.skipIf(!linux)(
  "SIGTERM to the reporter stops the run and retires all of it",
  async () => {
    const reported = start("stall-hang.fixture.ts", "300");
    await until(() => existsSync(reported.ready), "the test to block");
    reported.run.kill("SIGTERM");
    expect(await reported.run.exited).toBe(143);
    expect(reported.marked()).toEqual([]);
    expect(readdirSync(reported.temp)).toEqual([]);
  },
  60_000,
);

test.skipIf(!linux)(
  "a reporter killed outright still has its run retired",
  async () => {
    const reported = start("stall-hang.fixture.ts", "300");
    await until(() => existsSync(reported.ready), "the test to block");
    reported.run.kill("SIGKILL");
    await reported.run.exited;
    await until(() => reported.marked().length === 0, "the run to retire");
    await until(() => readdirSync(reported.temp).length === 0, "the scratch to go");
  },
  60_000,
);
