// The suite's entry point. It runs a conformance command in a process group of its own with a
// fresh scratch root, waits for it to exit, then kills the whole group and removes the root,
// whatever the command did. Teardown after an anomaly is this wrapper's job, not the harness's:
// the harness exits at once (support/rows.ts `fatal`), and the servers under test, targets and
// helpers it started die with the group. See README.md, "Threat model and non-goals".
//
//   bun conformance/run.ts -- <command> [args...]
//
// Exits with the command's code; a command that died from a signal is a failure.
import { relayServerBinary } from "../scripts/build-server.ts";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { scratchRoot } from "./launcher.ts";

// Bun may or may not keep the `--` in argv; the command is whatever follows it.
const rest = process.argv.slice(2);
let build = true;
while (rest[0] === "--no-build") {
  build = false;
  rest.shift();
}
const command = rest[0] === "--" ? rest.slice(1) : rest;
if (!command.length) {
  process.stderr.write("usage: bun conformance/run.ts [--no-build] -- <command> [args...]\n");
  process.exit(2);
}
if (build && !process.env.WAFFLE_RELAY_SERVER_IMAGE) relayServerBinary();
const root = mkdtempSync(join(scratchRoot(), "relay-conformance-run-"));
const child = spawn(command[0]!, command.slice(1), {
  detached: true,
  stdio: "inherit",
  env: { ...process.env, CONFORMANCE_SCRATCH_ROOT: root },
});
const group = child.pid;

/** Signals the command's whole group; a missing or invalid pid signals nothing. */
function signalGroup(signal: NodeJS.Signals): void {
  if (!Number.isInteger(group) || group! <= 0) return;
  try {
    process.kill(-group!, signal);
  } catch {}
}

// The group is not the terminal's foreground group, so Ctrl-C reaches only this process.
process.on("SIGINT", () => signalGroup("SIGINT"));
process.on("SIGTERM", () => signalGroup("SIGTERM"));
const status = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
  child.once("exit", (code, signal) => resolve({ code, signal }));
  child.once("error", (error) => resolve({ code: null, signal: `spawn error: ${error.message}` }));
});
signalGroup("SIGKILL");
rmSync(root, { recursive: true, force: true });
if (status.signal) process.stderr.write(`conformance command ended by ${status.signal}\n`);
process.exit(status.signal || status.code === null ? 1 : status.code);
