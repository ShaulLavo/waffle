import { fileURLToPath } from "node:url";
import { expect, test, setDefaultTimeout } from "bun:test";
import { testCap, SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

for (const selected of [
  "guest-constructor",
  "guest-bootstrap",
  "guest-post",
  "guest-stop",
  "control-exhaustion",
  "drain-failure",
]) {
  test(
    `real Runtime ${selected} preserves fault ownership across repeated disposal`,
    async () => {
      const child = Bun.spawn(
        [
          process.execPath,
          fileURLToPath(new URL("./threads-runtime-fault-control.ts", import.meta.url)),
          selected,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const watchdog = setTimeout(() => child.kill(), 22000);
      try {
        const [output, errors, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        expect(code, errors.concat("\n", output)).toBe(0);
        expect(output).toContain(`fault case passed: ${selected}`);
      } finally {
        clearTimeout(watchdog);
        child.kill();
        await child.exited;
      }
    },
    testCap(1, 22_000),
  );
}
