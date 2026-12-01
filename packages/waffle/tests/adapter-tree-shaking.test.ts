import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import manifest from "../package.json" with { type: "json" };

const packageRoot = resolve(import.meta.dir, "..");

async function bundleFromPackage(
  source: string,
  target: "browser" | "node" = "browser",
): Promise<{ code: string; inputs: string[] }> {
  const scratch = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "waffle-side-effects-"));
  try {
    const scope = join(scratch, "node_modules/@waffle-os");
    await mkdir(scope, { recursive: true });
    await symlink(packageRoot, join(scope, "runtime"), "dir");
    const entry = join(scratch, "entry.ts");
    await writeFile(entry, source);
    const result = await Bun.build({
      entrypoints: [entry],
      target,
      format: "esm",
      minify: true,
      metafile: true,
    });
    if (!result.success || !result.metafile || !result.outputs[0]) {
      throw new Error(result.logs.map(String).join("\n"));
    }
    const output = Object.values(result.metafile.outputs)[0];
    if (!output) throw new Error("Missing bundled output metadata");
    const inputs = Object.entries(output.inputs)
      .filter(([, contribution]) => contribution.bytesInOutput > 0)
      .map(([path]) => relative(packageRoot, resolve(path)).replaceAll("\\", "/"))
      .filter((path) => !path.startsWith("../"));
    return { code: await result.outputs[0].text(), inputs };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

test("adapter barrels tree-shake process services in browser and node builds", async () => {
  const host = await bundleFromPackage(
    'import { FilesystemClient } from "@waffle-os/runtime/adapter/host"; console.log(FilesystemClient);\n',
    "browser",
  );
  expect(host.inputs).toContain("fs/client.ts");
  for (const heavy of [
    "proc/supervisor.ts",
    "proc/registry.ts",
    "proc/worker-client.ts",
    "proc/pipes.ts",
    "browser/process-broker.ts",
  ]) {
    expect(host.inputs).not.toContain(heavy);
  }

  const worker = await bundleFromPackage(
    'import { normalize } from "@waffle-os/runtime/adapter/worker"; console.log(normalize("/a/../b"));\n',
    "browser",
  );
  expect(worker.inputs).toContain("core/path.ts");
  for (const heavy of [
    "proc/abi.ts",
    "proc/worker-client.ts",
    "proc/worker-pipes.ts",
    "proc/pipes.ts",
    "browser/runtime-terminals.ts",
  ]) {
    expect(worker.inputs).not.toContain(heavy);
  }

  const hostNode = await bundleFromPackage(
    'import { FilesystemClient } from "@waffle-os/runtime/adapter/host"; console.log(FilesystemClient);\n',
    "node",
  );
  expect(hostNode.inputs).toContain("dist/fs/client.js");
  for (const heavy of [
    "dist/proc/supervisor.js",
    "dist/proc/registry.js",
    "dist/proc/worker-client.js",
    "dist/proc/pipes.js",
    "dist/browser/process-broker.js",
  ]) {
    expect(hostNode.inputs).not.toContain(heavy);
  }
});

test("sideEffects lists existing source and dist targets and preserves worker/bootstrap registrations", async () => {
  expect(Array.isArray(manifest.sideEffects)).toBe(true);
  for (const entry of manifest.sideEffects) {
    if (entry.includes("*")) {
      const pattern = entry.replace(/^\.\//, "");
      const matches = Array.from(new Bun.Glob(pattern).scanSync({ cwd: packageRoot }));
      expect(matches.length).toBeGreaterThan(0);
      continue;
    }
    expect(existsSync(resolve(packageRoot, entry))).toBe(true);
  }

  const expectedRegistrations: readonly [specifier: string, marker: RegExp][] = [
    ["@waffle-os/runtime/workers/fs", /addEventListener\(["']message["']|\.onmessage\s*=/],
    ["@waffle-os/runtime/workers/preview1", /\.onmessage\s*=/],
    ["@waffle-os/runtime/workers/notification", /\.onmessage\s*=/],
    [resolve(packageRoot, "testing/fixtures/storage-lifecycle-fs-worker.ts"), /filesystem-service/],
    [resolve(packageRoot, "dist/testing/page-runner/framework-bootstrap.js"), /__waffle/i],
    [resolve(packageRoot, "tests/fixtures/recovery-r42-owner.ts"), /r42-arm/],
  ];

  for (const [specifier, marker] of expectedRegistrations) {
    const bundled = await bundleFromPackage(`import ${JSON.stringify(specifier)};\n`);
    expect(bundled.code).toMatch(marker);
  }
  const recovery = await bundleFromPackage(
    `import ${JSON.stringify(resolve(packageRoot, "tests/fixtures/recovery-r42-owner.ts"))};\n`,
  );
  expect(recovery.inputs).toContain("tests/fixtures/persistent-lifecycle-r2-owner.ts");
});
