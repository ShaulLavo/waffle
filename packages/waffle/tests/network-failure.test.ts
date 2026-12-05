import { fileURLToPath } from "node:url";
import { expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

setDefaultTimeout(SUBPROCESS_TEST_MS);

for (const mode of ["initial", "metadata", "first", "later", "runtime"]) {
  test(`translated owner ${mode} failure retires without export reentry`, () => {
    const control = fileURLToPath(new URL("./network-failure-control.ts", import.meta.url));
    const output = execFileSync(process.execPath, [control, mode], {
      encoding: "utf8",
      timeout: CHILD_LIMIT_MS,
    });
    console.log(output.trim());
    expect(output).toContain('"entries":');
  });
}
