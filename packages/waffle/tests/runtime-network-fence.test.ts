import { fileURLToPath } from "node:url";
import { expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

setDefaultTimeout(SUBPROCESS_TEST_MS);

test("runtime disposal with unsettled socket cleanup rejects and keeps the filesystem", () => {
  const script = fileURLToPath(new URL("./fixtures/network-fence-script.ts", import.meta.url));
  const output = execFileSync(process.execPath, [script], { encoding: "utf8", timeout: 20_000 });
  expect(output).toContain("fence retained filesystem after socket cleanup failure");
});
