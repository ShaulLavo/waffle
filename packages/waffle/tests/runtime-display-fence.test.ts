import { fileURLToPath } from "node:url";
import { expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

setDefaultTimeout(SUBPROCESS_TEST_MS);

for (const mode of [
  "throw",
  "abandoned",
  "late-unbounded",
  "late-bounded",
  "pending",
  "failed-wait",
  "failed-wait-after-suspend",
])
  test(`Runtime retains owned display retirement on ${mode}`, () => {
    const script = fileURLToPath(
      new URL("./fixtures/gpu/runtime-display-fence-launcher.ts", import.meta.url),
    );
    const output = execFileSync(process.execPath, [script, mode], {
      encoding: "utf8",
      timeout: CHILD_LIMIT_MS,
    });
    expect(output).toContain(`display ${mode} retains the actual Runtime guard and filesystem`);
  });
