import { copyFile } from "node:fs/promises";
import { resolve } from "node:path";
import { NETWORK_ASSETS, networkInputHash } from "./build-network.js";
import { gpuSize } from "./gpu-size.js";
import { networkSize } from "./network-size.js";
import { runtimeSize } from "./runtime-size.js";

async function measure(root: string) {
  const [runtime, network, gpu] = await Promise.all([
    runtimeSize(root),
    networkSize(root),
    gpuSize(root),
  ]);
  const { kernelWorkerFlowsGzip: flows, ...bundles } = runtime;
  return {
    ...bundles,
    "kernel IDB page gzip": flows.idb.pageOnly,
    "kernel IDB first root gzip": flows.idb.firstRoot,
    "kernel IDB first guest gzip": flows.idb.firstGuest,
    "kernel IDB install gzip": flows.idb.installUnion,
    "kernel OPFS page gzip": flows.opfs.pageOnly,
    "kernel OPFS first root gzip": flows.opfs.firstRoot,
    "kernel OPFS first guest gzip": flows.opfs.firstGuest,
    "kernel OPFS install gzip": flows.opfs.installUnion,
    "kernel emitted chunks gzip": flows.totalEmitted,
    "network.wasm raw": network.wasm,
    "network.wasm gzip": network.wasmGzip,
    "network Wasm loader gzip": network.loaderGzip,
    "network.buffer.js raw": network.generatedRaw,
    "network minified chunk raw": network.chunkRaw,
    "network minified chunk gzip": network.chunkGzip,
    "network buffer loader gzip": network.bufferLoaderGzip,
    "GPU display gzip": gpu.display,
    "GPU guest gzip": gpu.guest,
    "GPU service gzip": gpu.service,
  };
}

async function readSizes(path: string): Promise<Map<string, number>> {
  const data: unknown = await Bun.file(path).json();
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new Error(`Invalid artifact sizes in ${path}`);
  const sizes = new Map<string, number>();
  for (const [name, size] of Object.entries(data)) {
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0)
      throw new Error(`Invalid size for ${name} in ${path}`);
    sizes.set(name, size);
  }
  if (sizes.size === 0) throw new Error(`Missing measurements in ${path}`);
  return sizes;
}

/**
 * The summary table. A row only one side measured has no delta: a new row shows "new" next to its
 * size and a removed row shows "removed", so neither reads as growth from or to zero.
 */
export function sizeTable(
  head: ReadonlyMap<string, number>,
  base?: ReadonlyMap<string, number>,
): string {
  const lines = ["### Runtime artifact sizes", ""];
  if (!base) {
    lines.push("| Artifact | Bytes |", "| --- | ---: |");
    for (const [name, size] of head) lines.push(`| ${name} | ${size} |`);
    return lines.join("\n");
  }
  lines.push(
    "| Artifact | Merge base (B) | PR head (B) | Delta (B) |",
    "| --- | ---: | ---: | ---: |",
  );
  for (const label of new Set(Array.from(base.keys()).concat(Array.from(head.keys())))) {
    const before = base.get(label);
    const after = head.get(label);
    lines.push(`| ${label} | ${before ?? "—"} | ${after ?? "—"} | ${delta(before, after)} |`);
  }
  return lines.join("\n");
}

function delta(before: number | undefined, after: number | undefined): string {
  if (before === undefined) return "new";
  if (after === undefined) return "removed";
  const change = after - before;
  return `${change > 0 ? "+" : ""}${change}`;
}

async function report(headPath: string, basePath?: string) {
  const head = await readSizes(headPath);
  return sizeTable(head, basePath ? await readSizes(basePath) : undefined);
}

async function reuseNetwork(source: string, target: string): Promise<void> {
  if ((await networkInputHash(source)) !== (await networkInputHash(target))) return;
  await Promise.all(
    NETWORK_ASSETS.map((name) =>
      copyFile(resolve(source, "browser/net", name), resolve(target, "browser/net", name)),
    ),
  );
}

if (import.meta.main) {
  const [command, path, baseline] = process.argv.slice(2);
  if (command === "measure" && path) {
    const root = resolve(path);
    process.chdir(root);
    console.log(JSON.stringify(await measure(root)));
  } else if (command === "report" && path) {
    console.log(await report(path, baseline));
  } else if (command === "reuse-network" && path && baseline) {
    await reuseNetwork(path, baseline);
  } else {
    throw new Error(
      "Use artifact-sizes.ts measure PACKAGE_ROOT, report HEAD_JSON [BASE_JSON], or reuse-network SOURCE_PACKAGE TARGET_PACKAGE",
    );
  }
}
