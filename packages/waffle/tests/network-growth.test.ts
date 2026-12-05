import { fileURLToPath } from "node:url";
import { expect, test, setDefaultTimeout } from "bun:test";
import { OWNED_CLEANUP_MS } from "../scripts/owned-command.ts";
import { SubprocessBudget } from "./owned-subprocess.ts";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

// Each control runs in an owned child process whose limit is only a hang guard; speed is not
// what it checks. Under stress-ng the slowest runs took 88 s (wasm) and 293 s (buffer, about 16 s
// of CPU), far past the old 45 s guard. The file shares one budget, so the first wedged child
// spends it, later controls fail at once, and the whole file ends well inside the Core CI job's
// 35 minute cap instead of being cancelled with it.
const budget = new SubprocessBudget("network-growth.test.ts", 12 * 60_000);
/** Spawn, output capture and assertions after the child's own deadline and cleanup. */
const CAP_SLACK_MS = 5_000;

async function control(script: string, args: readonly string[], limitMs: number) {
  const path = fileURLToPath(new URL(script, import.meta.url));
  const ran = await budget
    .child(args.join(" "), limitMs + OWNED_CLEANUP_MS)
    .run([process.execPath, path].concat(args), { limitMs });
  expect(ran.exitCode, ran.stdout.concat(ran.stderr)).toBe(0);
  return ran.stdout;
}

const growthLimitMs = { wasm: 300_000, buffer: 600_000 };
for (const form of ["wasm", "buffer"] as const) {
  test(
    `${form} all 136 slabs preserve fragmented full queues and reuse`,
    async () => {
      const output = await control("./network-growth-control.ts", [form], growthLimitMs[form]);
      expect(output).toContain('"growthPages":');
      console.log(output.trim());
    },
    growthLimitMs[form] + OWNED_CLEANUP_MS + CAP_SLACK_MS,
  );
}

const RESOURCE_LIMIT_MS = 60_000;
for (const form of ["wasm", "buffer"]) {
  for (const mode of ["churn", "envelope"]) {
    test(
      `${form} ${mode} refuses without allocation and stays healthy`,
      async () => {
        const output = await control(
          "./network-resource-control.ts",
          [form, mode],
          RESOURCE_LIMIT_MS,
        );
        expect(output).toContain('"result":"pass"');
      },
      RESOURCE_LIMIT_MS + OWNED_CLEANUP_MS + CAP_SLACK_MS,
    );
  }
}
