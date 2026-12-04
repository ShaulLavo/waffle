/**
 * Runs `bun test` with this package's arguments and fails it when it stalls. A test that blocks
 * its thread forever (an untimed `Atomics.wait`) cannot be stopped by Bun's per-test timeout,
 * so the job would hang until CI kills it, with no word of where. The work happens in
 * `test-stall-supervisor.ts`, started in a process group of its own so that it can still retire
 * the run if this process is killed outright. SIGINT and SIGTERM here stop the run; the exit
 * code is the supervisor's.
 *
 * Usage: bun tooling/test-stall-reporter.ts ./tests --parallel=2
 */
import { constants } from "node:os";
import { join } from "node:path";

const supervisor = Bun.spawn(
  [process.execPath, join(import.meta.dir, "test-stall-supervisor.ts")].concat(Bun.argv.slice(2)),
  {
    env: { ...process.env, WAFFLE_TEST_REPORTER: String(process.pid) },
    detached: true,
    stdio: ["ignore", "inherit", "inherit"],
  },
);
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => supervisor.kill(signal));
const code = await supervisor.exited;
const signal = supervisor.signalCode;
process.exit(signal === null ? code : 128 + signalNumber(signal));

function signalNumber(signal: number | NodeJS.Signals): number {
  return typeof signal === "number" ? signal : constants.signals[signal];
}
