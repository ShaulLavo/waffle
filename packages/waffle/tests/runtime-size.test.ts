import { resolve, relative } from "node:path";
import { expect, test } from "bun:test";
import { kernelWorkerFlows, splitGraph, type SplitGraph } from "../tooling/runtime-size";

const FLOW_FIXTURE = resolve(import.meta.dir, "fixtures/size-flows");

/** Each chunk as its sorted source modules, chunks sorted, so assertions name exact unions. */
function describeChunks(graph: SplitGraph, chunks: ReadonlySet<string>): string[][] {
  const described = Array.from(chunks, (chunk) => graph.inputs(chunk).toSorted());
  return described.sort((a, b) => a.join().localeCompare(b.join()));
}

test("flow rows seed dynamic entries and count each shared chunk once", async () => {
  const graph = await splitGraph(["entry.ts"], FLOW_FIXTURE);
  const flow = (imports: readonly string[]) => describeChunks(graph, graph.flowChunks(imports));
  const eager = ["eager.ts", "entry.ts"];
  expect(flow([])).toEqual([eager]);
  // Naming an eager module adds nothing.
  expect(flow(["eager.ts"])).toEqual([eager]);
  // The bootstrap entry chunk counts even though its implementation lives in a shared chunk.
  expect(flow(["disk-bootstrap.ts"])).toEqual([["disk-bootstrap.ts"], ["disk-impl.ts"], eager]);
  expect(flow(["disk-bootstrap.ts", "other.ts"])).toEqual([
    ["disk-bootstrap.ts"],
    ["disk-impl.ts"],
    eager,
    ["other.ts"],
  ]);
  // Opening a root loads the root request's chunks, never the separate view request's.
  expect(flow(["root.ts"])).toEqual([eager, ["handle-common.ts"], ["root.ts"]]);
  expect(flow(["view.ts"])).toEqual([eager, ["handle-common.ts"], ["view.ts"]]);
  // A module the worker never passes to `import()` cannot seed a flow.
  expect(() => graph.flowChunks(["disk-impl.ts"])).toThrow("neither eager nor a dynamic entry");

  // Every chunk counts once: the union of all requests is exactly the emitted graph.
  const all = graph.flowChunks(["disk-bootstrap.ts", "other.ts", "root.ts", "view.ts"]);
  expect(all.size).toBe(7);
  expect(graph.gzip(all)).toBe(graph.totalGzip);
});

test("every kernel-worker flow names an eager module or a real dynamic entry", async () => {
  const flows = kernelWorkerFlows(await splitGraph(["browser/fs-worker.ts"]), {
    pageGzip: 0,
    guestAdapterGzip: 0,
  });
  for (const backend of [flows.idb, flows.opfs]) {
    expect(backend.installUnion).toBe(backend.firstGuest);
    expect(backend.firstGuest).toBeLessThanOrEqual(flows.totalEmitted);
  }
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

const allowedLinkLeaves: Readonly<Record<string, readonly string[]>> = {
  "index.ts": ["link/issuance.ts"],
  "browser/worker.ts": ["link/dylink.ts"],
};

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
    ).toEqual(allowedLinkLeaves[entry] ?? []);
  });
}

function staticEntryInputs(
  metafile: NonNullable<Awaited<ReturnType<typeof Bun.build>>["metafile"]>,
  root: string,
): Set<string> {
  const entryKey = Object.entries(metafile.outputs).find(([, output]) => output.entryPoint)?.[0];
  expect(entryKey).toBeDefined();
  const visited = new Set<string>();
  const queue = [entryKey!];
  const staticInputs = new Set<string>();
  while (queue.length > 0) {
    const key = queue.pop()!;
    if (visited.has(key)) continue;
    visited.add(key);
    const output = metafile.outputs[key];
    if (!output) continue;
    for (const path of Object.keys(output.inputs)) staticInputs.add(relative(root, resolve(path)));
    for (const imported of output.imports) {
      if (imported.kind !== "dynamic-import") queue.push(imported.path);
    }
  }
  return staticInputs;
}

test("browser/worker.ts keeps link/dylink.ts behind the lazy group/member.ts import", async () => {
  const root = resolve(import.meta.dir, "..");
  const build = await Bun.build({
    entrypoints: [resolve(root, "browser/worker.ts")],
    target: "browser",
    format: "esm",
    splitting: true,
    metafile: true,
  });
  expect(build.success).toBe(true);
  if (!build.metafile) throw new Error("missing worker build metadata");
  const staticInputs = staticEntryInputs(build.metafile, root);
  expect(Array.from(staticInputs).filter((path) => /(?:^|\/)link\//.test(path))).toEqual([]);
});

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
  const staticInputs = staticEntryInputs(build.metafile, root);
  expect(Array.from(staticInputs)).not.toContain("proc/supervisor.ts");
});
