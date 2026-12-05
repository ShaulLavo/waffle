import { afterEach, expect, test, setDefaultTimeout } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

const reporter = join(import.meta.dir, "..", "tooling", "test-stall", "reporter.ts");
const linux = process.platform === "linux";
/** Hang caps for a run to end or retire; the run itself takes about a second. */
const SETTLE_MS = 30_000;

const scratches: string[] = [];
afterEach(() => {
  for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratches.push(dir);
  return dir;
}

/**
 * A reporter run with its own temporary root and a mark every process it starts inherits.
 * `path` replaces PATH, to stand in or leave out the tools the stall report runs.
 */
function start(
  fixture: string,
  stallSeconds: string,
  path = process.env.PATH,
  extra: Record<string, string> = {},
) {
  const root = scratchDir("stall-reporter-test-");
  const temp = join(root, "tmp");
  mkdirSync(temp);
  const mark = `${process.pid}-${crypto.randomUUID()}`;
  const ready = join(root, "ready");
  const run = Bun.spawn([process.execPath, reporter, `./tooling/fixtures/${fixture}`], {
    env: {
      ...process.env,
      PATH: path,
      TMPDIR: temp,
      STALL_REPORTER_MARK: mark,
      STALL_READY: ready,
      WAFFLE_TEST_STALL_SECONDS: stallSeconds,
      ...extra,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  let text = "";
  const pump = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
  };
  const drained = Promise.all([pump(run.stdout), pump(run.stderr)]);
  return {
    run,
    temp,
    ready,
    /** Processes still carrying this run's mark: the reporter, its supervisor, tests, children. */
    marked: () => marked(mark),
    printed: (needle: string) => text.includes(needle),
    output: async () => {
      await drained;
      return text;
    },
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
  "each test owns the commands it starts as it would under a plain bun test",
  async () => {
    const reported = start("stall-owner.fixture.ts", "300");
    expect(await reported.run.exited).toBe(0);
    expect(await reported.output()).toContain("1 pass");
    expect(reported.marked()).toEqual([]);
  },
  60_000,
);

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

/** A stand-in gdb that never finishes and whose own child inherits its stdout. */
function hangingGdb(started?: string): string {
  const tools = scratchDir("stall-tools-");
  const mark = started ? `: > '${started}'\n` : "";
  writeFileSync(join(tools, "gdb"), `#!/bin/sh\n${mark}/bin/sleep 600\n`, { mode: 0o755 });
  return tools;
}

test.skipIf(!linux)(
  "a stack tool that hangs cannot keep SIGTERM from stopping a stalled run",
  async () => {
    // The stall report must yield to the signal and retire the tool's child, which holds the
    // tool's output pipe open.
    const started = join(scratchDir("stall-tool-"), "started");
    const tools = hangingGdb(started);
    const stubbed = start("stall-hang.fixture.ts", "1", `${tools}:${process.env.PATH}`);
    await until(() => existsSync(started), "the stack tool to start");
    stubbed.run.kill("SIGTERM");
    expect(await stubbed.run.exited).toBe(143);
    expect(stubbed.marked()).toEqual([]);
    expect(readdirSync(stubbed.temp)).toEqual([]);
  },
  60_000,
);

test.skipIf(!linux)(
  "a stalled run stops even when no stack tool is installed",
  async () => {
    // An empty PATH: no bun, gdb, sudo or pgrep to find.
    const reported = start("stall-hang.fixture.ts", "1", scratchDir("no-tools-"));
    expect(await reported.run.exited).toBe(1);
    const output = await reported.output();
    expect(output).toMatch(
      /pid \d+: a test is in flight in tooling\/fixtures\/stall-hang\.fixture\.ts/,
    );
    expect(output).toContain("(gdb could not attach)");
    expect(output).toContain("[test-stall] stopping the test run.");
    expect(reported.marked()).toEqual([]);
    expect(readdirSync(reported.temp)).toEqual([]);
  },
  60_000,
);

test.skipIf(!linux)(
  "a stall stays a failure when its test finishes while the stacks are collected",
  async () => {
    const root = scratchDir("stall-release-");
    const started = join(root, "tool-started");
    const release = join(root, "release");
    const tools = hangingGdb(started);
    const reported = start("stall-release.fixture.ts", "1", `${tools}:${process.env.PATH}`, {
      STALL_RELEASE: release,
    });
    await until(() => existsSync(started), "the stack tool to start");
    // The stalled test passes now, while the stack tool still runs.
    writeFileSync(release, "");
    expect(await reported.run.exited).toBe(1);
    expect(await reported.output()).toContain("[test-stall] no test started or ended");
    expect(reported.marked()).toEqual([]);
    expect(readdirSync(reported.temp)).toEqual([]);
  },
  60_000,
);

for (const [loss, lose] of [
  ["deleted", (marks: string) => rmSync(marks)],
  ["unreadable", (marks: string) => chmodSync(marks, 0o000)],
] as const)
  test.skipIf(!linux)(
    `a progress file that is ${loss} stops the run and retires all of it`,
    async () => {
      const reported = start("stall-hang.fixture.ts", "300");
      await until(() => existsSync(reported.ready), "the test to block");
      const [progress] = readdirSync(reported.temp).filter((name) =>
        name.startsWith("waffle-test-progress-"),
      );
      lose(join(reported.temp, progress!, "marks"));
      expect(await reported.run.exited).toBe(1);
      expect(await reported.output()).toContain("[test-stall] cannot read the progress marks");
      expect(reported.marked()).toEqual([]);
      expect(readdirSync(reported.temp)).toEqual([]);
    },
    60_000,
  );
