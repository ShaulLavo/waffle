import { gzipSync } from "node:zlib";
import { resolve, relative } from "node:path";
import { expect, test } from "bun:test";
import { checkCoreBudget, CORE_BUDGET_BYTES, kernelWorkerFlows } from "../tooling/runtime-size";

test("core gzip budget rejects every byte beyond its configured limit", () => {
  expect(() => checkCoreBudget(CORE_BUDGET_BYTES)).not.toThrow();
  expect(() => checkCoreBudget(CORE_BUDGET_BYTES + 1)).toThrow("by 1 B");
});

test("kernel-worker flow rows grow along each flow and stay within the emitted graph", async () => {
  const flows = await kernelWorkerFlows();
  for (const backend of [flows.idb, flows.opfs]) {
    expect(backend.pageOnly).toBeGreaterThan(0);
    expect(backend.firstRoot).toBeGreaterThanOrEqual(backend.pageOnly);
    expect(backend.firstGuest).toBeGreaterThanOrEqual(backend.pageOnly);
    expect(backend.firstGuest).toBeLessThan(flows.totalEmitted);
    expect(backend.installUnion).toBeGreaterThan(backend.firstGuest);
  }
  expect(flows.idb.pageOnly).not.toBe(flows.opfs.pageOnly);
});

test("the full core keeps all exports without loading the process service", async () => {
  const root = resolve(import.meta.dir, "..");
  const build = await Bun.build({
    entrypoints: [resolve(root, "core/index.ts")],
    target: "browser",
    format: "esm",
    minify: true,
    metafile: true,
  });
  expect(build.success).toBe(true);
  if (!build.metafile) throw new Error("missing full-core build metadata");
  const outputs = Object.values(build.metafile.outputs);
  expect(outputs).toHaveLength(1);
  expect(outputs[0]?.exports.toSorted()).toEqual(["Wasi", "WasiExit", "dirname", "normalize"]);
  const processInputs = Object.keys(build.metafile.inputs)
    .map((path) => relative(root, resolve(path)))
    .filter((path) => path.startsWith("proc/"));
  processInputs.sort();
  expect(processInputs).toEqual(["proc/intrinsics/core.ts"]);
  const output = build.outputs[0];
  if (!output) throw new Error("missing full-core artifact");
  const size = gzipSync(Buffer.from(await output.arrayBuffer()), { level: 9 }).length;
  expect(() => checkCoreBudget(size)).not.toThrow();
});

for (const entry of ["core/index.ts", "proc/index.ts"]) {
  test(`${entry} excludes the network loader, native implementation and WASM assets`, async () => {
    const root = resolve(import.meta.dir, "..");
    const build = await Bun.build({
      entrypoints: [resolve(root, entry)],
      target: "browser",
      format: "esm",
      metafile: true,
    });
    expect(build.success).toBe(true);
    if (!build.metafile) throw new Error("missing bundle metadata");
    const inputs = Object.keys(build.metafile.inputs);
    expect(
      inputs.filter((path) =>
        /browser\/net\/(?:module|namespace)\.ts$|network\/.*\.rs$|\.wasm$/.test(path),
      ),
    ).toEqual([]);
    expect(build.outputs.some((output) => output.path.endsWith(".wasm"))).toBe(false);
  });
}

for (const entry of ["index.ts", "core/index.ts", "proc/index.ts", "browser/worker.ts"]) {
  test(`${entry} excludes the linker implementation`, async () => {
    const root = resolve(import.meta.dir, "..");
    const build = await Bun.build({
      entrypoints: [resolve(root, entry)],
      target: "browser",
      format: "esm",
      metafile: true,
    });
    expect(build.success).toBe(true);
    if (!build.metafile) throw new Error("missing bundle metadata");
    expect(
      Object.keys(build.metafile.inputs)
        .filter((path) => /(?:^|\/)link\//.test(path))
        .map((path) => relative(root, resolve(path))),
    ).toEqual(entry === "index.ts" ? ["link/issuance.ts"] : []);
  });
}

test("the process broker imports only the tiny page issuance leaf", async () => {
  const root = resolve(import.meta.dir, "..");
  const build = await Bun.build({
    entrypoints: [resolve(root, "browser/process-broker.ts")],
    target: "browser",
    format: "esm",
    splitting: true,
    metafile: true,
  });
  expect(build.success).toBe(true);
  if (!build.metafile) throw new Error("missing broker build metadata");
  expect(
    Object.keys(build.metafile.inputs)
      .filter((path) => /(?:^|\/)link\//.test(path))
      .map((path) => relative(root, resolve(path))),
  ).toEqual(["link/issuance.ts"]);
  const entryKey = Object.entries(build.metafile.outputs).find(
    ([, output]) => output.entryPoint,
  )?.[0];
  expect(entryKey).toBeDefined();
  const visited = new Set<string>();
  const queue = [entryKey!];
  const staticInputs = new Set<string>();
  while (queue.length > 0) {
    const key = queue.pop()!;
    if (visited.has(key)) continue;
    visited.add(key);
    const output = build.metafile.outputs[key];
    if (!output) continue;
    for (const path of Object.keys(output.inputs)) staticInputs.add(relative(root, resolve(path)));
    for (const imported of output.imports) {
      if (imported.kind !== "dynamic-import") queue.push(imported.path);
    }
  }
  expect(Array.from(staticInputs)).not.toContain("proc/supervisor.ts");
});
