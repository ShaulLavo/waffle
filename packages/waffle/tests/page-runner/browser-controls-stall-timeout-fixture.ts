// Run by browser-controls-runner.test.ts as a nested `bun test`: a stalled test that Bun times
// out, and the serial test after it, which records what the timed-out test left running.
import { setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { stalledTest } from "./browser-controls-stall.js";

const capMs = 30_000;
setDefaultTimeout(60_000);
const directory = process.env.STALL_TIMEOUT_DIRECTORY ?? "";
const startDelayMs = Number(process.env.STALL_TIMEOUT_START_DELAY_MS ?? 0);
/** Bun times the stalled test out before a delayed start opens its stall. */
const beforeStallMs = 1_500;
/**
 * Without a start delay, Bun must time the test out after its control reaches the stall
 * checkpoint. A loaded host can take seconds to start the control, so the timeout is a child
 * limit, not a guess at how long the start takes; the body holds the stall until then.
 */
const afterStallMs = 20_000;
const resultPath = join(directory, "result.json");
const fixture = join(import.meta.dir, "browser-controls-process-fixture.ts");

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const state = /^State:\s+(\S)/m.exec(
    Bun.spawnSync(["cat", `/proc/${pid}/status`]).stdout.toString(),
  );
  return state?.[1] !== "Z";
}

function openStallWriters(): number {
  return readdirSync("/proc/self/fd").filter((fd) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`).endsWith(".stall-pipe");
    } catch {
      return false;
    }
  }).length;
}

test.serial(
  "a stalled test that Bun times out",
  stalledTest(capMs, async (session) => {
    // A slow start: Bun may time the test out before it opens its stall.
    await Bun.sleep(startDelayMs);
    const env = session.open(resultPath);
    const child = Bun.spawn([process.execPath, fixture, "supervise", "pass", resultPath], {
      // A control slow to stop, so the next test sees it unless the teardown waited for it.
      env: { ...process.env, ...env, BROWSER_CONTROLS_STALL_LINGER_MS: "1000" },
      timeout: capMs,
      stdout: "ignore",
      stderr: "ignore",
    });
    session.track(child);
    await session.hold(resultPath, capMs, child.exited);
    await child.exited;
  }),
  startDelayMs > 0 ? beforeStallMs : afterStallMs,
);

test.serial("the next test", async () => {
  const marker = `${resultPath}.controls.json.stalled-pid`;
  const stalled = existsSync(marker) ? Number(await Bun.file(marker).text()) : 0;
  const atStart = {
    controlRunning: stalled > 0 && alive(stalled),
    openStallWriters: openStallWriters(),
  };
  // Outlast the timed-out body's start delay, then check it started nothing.
  await Bun.sleep(Math.max(0, startDelayMs - beforeStallMs) + 500);
  await Bun.write(
    join(directory, "next-test.json"),
    JSON.stringify({
      stalled: stalled > 0,
      atStart,
      lateStall: existsSync(`${resultPath}.stall-pipe`),
      openStallWriters: openStallWriters(),
    }),
  );
});
