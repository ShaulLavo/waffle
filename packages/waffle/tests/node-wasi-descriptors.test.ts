import { expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type * as NodeWasiFixture from "./fixtures/node-wasi-descriptors.ts";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

setDefaultTimeout(SUBPROCESS_TEST_MS);

const root = resolve(import.meta.dir, "..");
const BUNDLE_NAME = "node-wasi-descriptors.mjs";

// The bundle is built outside the package: a test that copies the package directory while this one
// runs must not find a scratch directory that vanishes under it.
async function buildFixture(scratch: string, _fixture?: typeof NodeWasiFixture): Promise<void> {
  const output = await Bun.build({
    entrypoints: ["tests/fixtures/node-wasi-descriptors.ts"],
    target: "node",
    outdir: scratch,
    naming: BUNDLE_NAME,
  });
  if (!output.success) throw new Error(output.logs.join("\n"));
}

test("Node WASI descriptor routing preserves native and Waffle namespaces", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-node-wasi-descriptors-"));
  const bundle = join(scratch, BUNDLE_NAME);
  try {
    await buildFixture(scratch);
    expect(existsSync(bundle)).toBe(true);
    expect(
      execFileSync("node", ["--no-warnings", bundle], { cwd: root, encoding: "utf8" }),
    ).toContain("Node WASI descriptor routing and mixed poll passed");
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
});
