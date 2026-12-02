import { gzipSync } from "node:zlib";
import { resolve } from "node:path";

// path_realpath, watch_next, path_probe, virtual /etc/machine-id, and advisory file locks:
// 17,596 B gzip on Bun 1.4.4 (2026-11-28). Allow ~10% headroom to catch accidental growth.
export const CORE_BUDGET_BYTES = 19_500;
export const VFS_GUEST_BUDGET_BYTES = 12_288;
export const VFS_OPFS_WORKER_BUDGET_BYTES = 10_240;
export const WORKSPACES_BUDGET_BYTES = 81_920;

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
  procGzip: number;
  workspacesGzip: number;
  previewServiceWorkerGzip: number;
}> {
  const root = resolve(import.meta.dir, "..");
  const [coreGzip, fsGzip, opfsWorkerGzip, procGzip, workspacesGzip, previewServiceWorkerGzip] =
    await Promise.all([
      bundle(resolve(root, "core/index.ts")),
      bundle(resolve(root, "vfs/wasi/adapter.ts")),
      bundle(resolve(root, "vfs/diskfs/opfs-io-worker.ts")),
      bundle(resolve(root, "proc/index.ts")),
      bundle(resolve(root, "workspaces.ts"), true),
      bundle(resolve(root, "preview/sw.ts"), true),
    ]);
  checkCoreBudget(coreGzip);
  checkBudget("vfs guest adapter", fsGzip, VFS_GUEST_BUDGET_BYTES);
  checkBudget("vfs opfs io worker", opfsWorkerGzip, VFS_OPFS_WORKER_BUDGET_BYTES);
  checkBudget("workspaces", workspacesGzip, WORKSPACES_BUDGET_BYTES);
  return {
    coreGzip,
    fsGzip,
    opfsWorkerGzip,
    procGzip,
    workspacesGzip,
    previewServiceWorkerGzip,
  };
}

if (import.meta.main) console.log(JSON.stringify(await runtimeSize(), null, 2));
