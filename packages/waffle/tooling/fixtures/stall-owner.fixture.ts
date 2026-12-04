import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { confirmsRetirement, startOwned } from "../../scripts/owned-command.ts";

test("a test under the reporter owns its commands as an outermost owner", async () => {
  expect(confirmsRetirement()).toBe(true);
  const stop = new AbortController();
  const command = startOwned(["/bin/sleep", "600"], { timeoutMs: 600_000, signal: stop.signal });
  // The fifth field of /proc/<pid>/stat is the process group: its own, as an outermost owner.
  const stat = readFileSync(`/proc/${command.pid}/stat`, "utf8");
  const group = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]);
  stop.abort();
  await command.result;
  expect(group).toBe(command.pid);
}, 30_000);
