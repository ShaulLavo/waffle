import { gzipSync } from "node:zlib";
import { resolve } from "node:path";

// path_realpath, watch_next, path_probe, virtual /etc/machine-id, and advisory file locks:
// 18,745 B gzip on Bun 1.4.4 (2026-12-02). Allow headroom to catch accidental growth.
export const CORE_BUDGET_BYTES = 19_500;
// Guest WASI adapter (`vfs/wasi/adapter.ts`): 10,769 B gzip (Spec §13 ceiling: 12 KiB).
const VFS_GUEST_BUDGET_BYTES = 12_288;
// OPFS I/O sibling worker (`vfs/diskfs/opfs-io-worker.ts`): 3,677 B gzip (Spec §13 ceiling: 10 KiB).
const VFS_OPFS_WORKER_BUDGET_BYTES = 10_240;
// Dedicated kernel owner (`browser/fs-worker.ts`, full closure with IDB+OPFS+Spec §12 RPC):
// 113,766 B gzip on Bun 1.4.4 (2026-12-02), down -27.6% from legacy fs-worker (157,110 B).
// Raised above the Spec §13 60 KiB hypothesis per AGENTS.md ("raise the budget… note the measured numbers").
const KERNEL_WORKER_BUDGET_BYTES = 125_000;
// Unique split-bundle asset union (browser/fs-worker + vfs/wasi/adapter + vfs/diskfs/opfs-io-worker):
// 129,119 B gzip across all emitted chunks on Bun 1.4.4 (2026-12-02).
const PERSISTENT_RUNTIME_UNION_BUDGET_BYTES = 142_000;
// Standalone `@waffle-os/runtime/workspaces` eager split entry (without lazy IDB/archive):
// 67,515 B gzip (Spec §13 ceiling: 80 KiB).
const WORKSPACES_EAGER_BUDGET_BYTES = 81_920;
// Standalone `@waffle-os/runtime/workspaces` full single-file closure (including lazy IDB + archive):
// 82,437 B gzip on Bun 1.4.4 (2026-12-02); ~9% headroom to catch accidental growth.
const WORKSPACES_BUDGET_BYTES = 90_112;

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

async function splitBundleSizes(
  entrypoints: readonly string[],
): Promise<{ readonly eagerGzip: number; readonly totalGzip: number }> {
  const result = await Bun.build({
    entrypoints: Array.from(entrypoints),
    target: "browser",
    format: "esm",
    minify: true,
    splitting: true,
    metafile: true,
  });
  if (!result.success || !result.metafile) throw new Error(result.logs.map(String).join("\n"));
  const requested = new Set(entrypoints.map((entry) => resolve(entry)));
  const outputs = result.metafile.outputs;
  const eagerKeys = new Set<string>();
  const queue = Object.keys(outputs).filter((key) => {
    const entryPoint = outputs[key]?.entryPoint;
    return entryPoint !== undefined && requested.has(resolve(entryPoint));
  });
  while (queue.length > 0) {
    const key = queue.shift()!;
    if (eagerKeys.has(key)) continue;
    eagerKeys.add(key);
    for (const imp of outputs[key]?.imports ?? []) {
      if (imp.kind === "import-statement" && outputs[imp.path] !== undefined) queue.push(imp.path);
    }
  }
  let eagerGzip = 0;
  let totalGzip = 0;
  for (const output of result.outputs) {
    if (!output.path.endsWith(".js")) continue;
    const gz = gzipSync(Buffer.from(await output.arrayBuffer()), { level: 9 }).length;
    totalGzip += gz;
    const normalized = output.path.replace(/^\.\//, "");
    if (eagerKeys.has(output.path) || eagerKeys.has(normalized)) eagerGzip += gz;
  }
  return { eagerGzip, totalGzip };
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
  checkBudget("workspaces", workspacesGzip, WORKSPACES_BUDGET_BYTES);
  return {
    coreGzip,
    fsGzip,
    opfsWorkerGzip,
    kernelWorkerGzip,
    persistentRuntimeUnionGzip,
    procGzip,
    workspacesEagerGzip,
    workspacesGzip,
    previewServiceWorkerGzip,
  };
}

if (import.meta.main) console.log(JSON.stringify(await runtimeSize(), null, 2));
