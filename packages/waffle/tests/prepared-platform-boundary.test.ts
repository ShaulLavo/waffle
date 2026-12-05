import { fileURLToPath } from "node:url";
import { expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

setDefaultTimeout(SUBPROCESS_TEST_MS);

const root = resolve(import.meta.dir, "../../..");
test("prepared integration callers never import the source-only platform fixture", () => {
  const files = execFileSync("git", ["ls-files", "-z", "*.ts"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
  const findings = files
    .filter((path) => !path.startsWith("packages/waffle/"))
    .filter((path) =>
      readFileSync(resolve(root, path), "utf8").includes("/tests/fixtures/shared-memory-platform."),
    );
  expect(findings).toEqual([]);
});
for (const mode of ["default", "bounded", "unbounded"])
  test(`prepared package-root ${mode} startup uses one issuance authority and rejects foreign objects`, () => {
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("./fixtures/prepared-runtime-control.ts", import.meta.url)), mode],
      { cwd: root, encoding: "utf8", timeout: CHILD_LIMIT_MS },
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });
