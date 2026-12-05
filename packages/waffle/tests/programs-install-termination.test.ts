import { fileURLToPath } from "node:url";
import { expect, test, setDefaultTimeout } from "bun:test";
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

const fixture = new URL("./programs-install-termination-debt.ts", import.meta.url);
const scenarios = [
  "sync-waiting",
  "async-waiting",
  "sync-later",
  "async-later",
  "sync-second",
  "async-second",
  "success",
];

async function runChild(scenario: string) {
  const child = Bun.spawn([process.execPath, fileURLToPath(fixture), scenario], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  const stop = () => {
    if (child.exitCode === null) child.kill("SIGKILL");
  };
  const interrupt = () => {
    stop();
    void child.exited.then(() => process.exit(130));
  };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  const deadline = setTimeout(stop, CHILD_LIMIT_MS);
  try {
    const code = await child.exited;
    return { code, stdout: await stdout, stderr: await stderr };
  } finally {
    clearTimeout(deadline);
    stop();
    await child.exited;
    await Promise.all([stdout, stderr]);
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
    console.log(`termination child ${scenario} joined ${child.pid}`);
  }
}

for (const scenario of scenarios) {
  test(
    `package physical termination ${scenario}`,
    async () => {
      const result = await runChild(scenario);
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toBe(`termination debt ${scenario} passed\n`);
    },
    SUBPROCESS_TEST_MS,
  );
}
