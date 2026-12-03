import { gzipSync } from "node:zlib";
import { resolve } from "node:path";

// Measured with `bun run size` on Bun 1.4.4 (2026-12-03); KiB is bytes / 1024.
// path_realpath, watch_next, path_probe, virtual /etc/machine-id, and advisory file locks:
// 18,756 B (18.32 KiB) gzip. Allow headroom to catch accidental growth.
export const CORE_BUDGET_BYTES = 19_500;
// Guest WASI adapter (`vfs/wasi/adapter.ts`): 12,593 B (12.30 KiB) gzip with spec-compliant
// `path_open_cooperative` symlink/reserved-parent/search-permission validation (`cooperative.ts`).
const VFS_GUEST_BUDGET_BYTES = 13_312;
// OPFS I/O sibling worker (`vfs/diskfs/opfs-io-worker.ts`): 3,677 B (3.59 KiB) gzip
// (Spec §13 ceiling: 10 KiB).
const VFS_OPFS_WORKER_BUDGET_BYTES = 10_240;
// Dedicated kernel owner (`browser/fs-worker.ts`, full closure with IDB+OPFS+Spec §12 RPC):
// 114,372 B (111.69 KiB) gzip, down 27.2% from the legacy fs-worker (157,110 B, 153.43 KiB).
// Raised above the Spec §13 60 KiB hypothesis per AGENTS.md ("raise the budget… note the measured numbers");
// ~8% headroom to catch accidental growth.
const KERNEL_WORKER_BUDGET_BYTES = 124_000;
// Unique split-bundle persistent runtime union (browser/fs-worker + browser/shared-fs page
// mount/ownership bootstrap + vfs/wasi/adapter + vfs/diskfs/opfs-io-worker):
// 138,521 B (135.27 KiB) gzip across all emitted chunks; ~9% headroom to catch accidental growth.
const PERSISTENT_RUNTIME_UNION_BUDGET_BYTES = 151_000;
// Standalone `@waffle-os/runtime/workspaces` eager split entry (catalog list/inspect, no disk/archive):
// 72,516 B (70.82 KiB) gzip (Spec §13 ceiling: 80 KiB).
const WORKSPACES_EAGER_BUDGET_BYTES = 81_920;
// Standalone `@waffle-os/runtime/workspaces` split open scenario (eager + lazy idb-disk):
// 74,886 B (73.13 KiB) gzip (Spec §13 ceiling: 80 KiB).
const WORKSPACES_OPEN_BUDGET_BYTES = 81_920;
// Standalone `@waffle-os/runtime/workspaces` split export/import scenario (eager + idb-disk + archive):
// 84,819 B (82.83 KiB) gzip; ~8% headroom to catch accidental growth.
const WORKSPACES_EXPORT_IMPORT_BUDGET_BYTES = 91_500;
// Standalone `@waffle-os/runtime/workspaces` single-file closure (including lazy IDB + archive):
// 81,688 B (79.77 KiB) gzip; ~8% headroom to catch accidental growth.
const WORKSPACES_BUDGET_BYTES = 88_400;

export function checkCoreBudget(gzipBytes: number): void {
  if (gzipBytes > CORE_BUDGET_BYTES)
    throw new Error(
      `core exceeds ${CORE_BUDGET_BYTES} B gzip budget by ${gzipBytes - CORE_BUDGET_BYTES} B`,
    );
}

function checkBudget(name: string, gzipBytes: number, budget: number): void {
  if (gzipBytes > budget)
    throw new Error(`${name} exceeds ${budget} B gzip budget by ${gzipBytes - budget} B`);
}

async function bundle(entrypoint: string, independent = false): Promise<number> {
  const result = await Bun.build({
    entrypoints: [entrypoint],
    target: "browser",
    format: "esm",
    minify: true,
    metafile: independent,
  });
  if (!result.success) throw new Error(result.logs.map(String).join("\n"));
  if (independent) checkIndependentBundle(entrypoint, result.metafile);
  const output = result.outputs.find((output) => output.path.endsWith(".js"));
  if (!output) throw new Error(`Missing bundle for ${entrypoint}`);
  return gzipSync(Buffer.from(await output.arrayBuffer()), { level: 9 }).length;
}

interface SplitScenarioSizes {
  readonly eagerGzip: number;
  readonly openGzip: number;
  readonly totalGzip: number;
}

async function splitBundleSizes(entrypoints: readonly string[]): Promise<SplitScenarioSizes> {
  const result = await Bun.build({
    entrypoints: Array.from(entrypoints),
    target: "browser",
    format: "esm",
    minify: true,
    splitting: true,
    metafile: true,
  });
  if (!result.success || !result.metafile) throw new Error(result.logs.map(String).join("\n"));
  const outputs = result.metafile.outputs;
  const sizesByKey = new Map<string, number>();
  let totalGzip = 0;
  for (const output of result.outputs) {
    if (!output.path.endsWith(".js")) continue;
    const gz = gzipSync(Buffer.from(await output.arrayBuffer()), { level: 9 }).length;
    totalGzip += gz;
    sizesByKey.set(output.path, gz);
    sizesByKey.set(output.path.replace(/^\.\//, ""), gz);
  }
  const sumReachable = (roots: readonly string[]): number => {
    const seen = new Set<string>();
    const queue = Array.from(roots);
    while (queue.length > 0) {
      const key = queue.shift()!;
      if (seen.has(key)) continue;
      seen.add(key);
      for (const imp of outputs[key]?.imports ?? []) {
        if (imp.kind === "import-statement" && outputs[imp.path] !== undefined)
          queue.push(imp.path);
      }
    }
    let sum = 0;
    for (const key of seen) sum += sizesByKey.get(key) ?? 0;
    return sum;
  };
  const requested = new Set(entrypoints.map((entry) => resolve(entry)));
  const entryKeys = Object.keys(outputs).filter((key) => {
    const entryPoint = outputs[key]?.entryPoint;
    return entryPoint !== undefined && requested.has(resolve(entryPoint));
  });
  const idbKeys = Object.keys(outputs).filter((key) =>
    outputs[key]?.entryPoint?.endsWith("idb-disk.ts"),
  );
  return {
    eagerGzip: sumReachable(entryKeys),
    openGzip: sumReachable(entryKeys.concat(idbKeys)),
    totalGzip,
  };
}

function checkIndependentBundle(entrypoint: string, metadata: Bun.BuildOutput["metafile"]): void {
  if (!metadata) throw new Error(`Missing build metadata for ${entrypoint}`);
  const dependencies = Object.keys(metadata.inputs);
  const runtime = dependencies.filter((path) =>
    /(^|\/)(runtime\.ts|browser\/(process-broker|shared-fs)\.ts)$/.test(path),
  );
  if (runtime.length) throw new Error(`${entrypoint} loaded runtime owners: ${runtime.join(", ")}`);
}

export async function runtimeSize(): Promise<{
  coreGzip: number;
  fsGzip: number;
  opfsWorkerGzip: number;
  kernelWorkerGzip: number;
  persistentRuntimeUnionGzip: number;
  procGzip: number;
  workspacesEagerGzip: number;
  workspacesOpenGzip: number;
  workspacesExportImportGzip: number;
  workspacesGzip: number;
  previewServiceWorkerGzip: number;
}> {
  const root = resolve(import.meta.dir, "..");
  const [
    coreGzip,
    fsGzip,
    opfsWorkerGzip,
    kernelWorkerGzip,
    persistentUnion,
    procGzip,
    workspacesSplit,
    workspacesGzip,
    previewServiceWorkerGzip,
  ] = await Promise.all([
    bundle(resolve(root, "core/index.ts")),
    bundle(resolve(root, "vfs/wasi/adapter.ts")),
    bundle(resolve(root, "vfs/diskfs/opfs-io-worker.ts")),
    bundle(resolve(root, "browser/fs-worker.ts")),
    splitBundleSizes([
      resolve(root, "browser/fs-worker.ts"),
      resolve(root, "browser/shared-fs.ts"),
      resolve(root, "vfs/wasi/adapter.ts"),
      resolve(root, "vfs/diskfs/opfs-io-worker.ts"),
    ]),
    bundle(resolve(root, "proc/index.ts")),
    splitBundleSizes([resolve(root, "workspaces.ts")]),
    bundle(resolve(root, "workspaces.ts"), true),
    bundle(resolve(root, "preview/sw.ts"), true),
  ]);
  const persistentRuntimeUnionGzip = persistentUnion.totalGzip;
  const workspacesEagerGzip = workspacesSplit.eagerGzip;
  const workspacesOpenGzip = workspacesSplit.openGzip;
  const workspacesExportImportGzip = workspacesSplit.totalGzip;
  checkCoreBudget(coreGzip);
  checkBudget("vfs guest adapter", fsGzip, VFS_GUEST_BUDGET_BYTES);
  checkBudget("vfs opfs io worker", opfsWorkerGzip, VFS_OPFS_WORKER_BUDGET_BYTES);
  checkBudget("vfs kernel worker", kernelWorkerGzip, KERNEL_WORKER_BUDGET_BYTES);
  checkBudget(
    "persistent runtime asset union",
    persistentRuntimeUnionGzip,
    PERSISTENT_RUNTIME_UNION_BUDGET_BYTES,
  );
  checkBudget("workspaces eager", workspacesEagerGzip, WORKSPACES_EAGER_BUDGET_BYTES);
  checkBudget("workspaces open", workspacesOpenGzip, WORKSPACES_OPEN_BUDGET_BYTES);
  checkBudget(
    "workspaces export/import",
    workspacesExportImportGzip,
    WORKSPACES_EXPORT_IMPORT_BUDGET_BYTES,
  );
  checkBudget("workspaces", workspacesGzip, WORKSPACES_BUDGET_BYTES);
  return {
    coreGzip,
    fsGzip,
    opfsWorkerGzip,
    kernelWorkerGzip,
    persistentRuntimeUnionGzip,
    procGzip,
    workspacesEagerGzip,
    workspacesOpenGzip,
    workspacesExportImportGzip,
    workspacesGzip,
    previewServiceWorkerGzip,
  };
}

if (import.meta.main) console.log(JSON.stringify(await runtimeSize(), null, 2));
