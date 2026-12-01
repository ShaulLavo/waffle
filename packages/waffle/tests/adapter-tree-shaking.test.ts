import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import manifest from "../package.json" with { type: "json" };

const packageRoot = resolve(import.meta.dir, "..");

async function bundleFromPackage(source: string): Promise<{ code: string; inputs: string[] }> {
  const scratch = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "waffle-side-effects-"));
  try {
    const scope = join(scratch, "node_modules/@waffle-os");
    await mkdir(scope, { recursive: true });
    await symlink(packageRoot, join(scope, "runtime"), "dir");
    const entry = join(scratch, "entry.ts");
    await writeFile(entry, source);
    const result = await Bun.build({
      entrypoints: [entry],
      target: "browser",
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

test("adapter barrels tree-shake process services when importing lightweight helpers", async () => {
  const host = await bundleFromPackage(
    'import { FilesystemClient } from "@waffle-os/runtime/adapter/host"; console.log(FilesystemClient);\n',
  );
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
  );
  for (const heavy of [
    "proc/abi.ts",
    "proc/worker-client.ts",
    "proc/worker-pipes.ts",
    "proc/pipes.ts",
    "browser/runtime-terminals.ts",
  ]) {
    expect(worker.inputs).not.toContain(heavy);
  }
});

test("sideEffects preserves worker entrypoints and references real source targets", async () => {
  expect(Array.isArray(manifest.sideEffects)).toBe(true);
  for (const entry of manifest.sideEffects) {
    if (entry.startsWith("./dist/")) continue;
    expect(existsSync(resolve(packageRoot, entry))).toBe(true);
  }

  for (const worker of [
    "@waffle-os/runtime/workers/fs",
    "@waffle-os/runtime/workers/preview1",
    "@waffle-os/runtime/workers/notification",
  ]) {
    const bundled = await bundleFromPackage(`import ${JSON.stringify(worker)};\n`);
    expect(bundled.code.trim().length).toBeGreaterThan(0);
  }
});
