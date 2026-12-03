import { gzipSync } from "node:zlib";
import { resolve } from "node:path";

// Measured with `bun run size` on Bun 1.4.4 (2026-12-03); KiB is bytes / 1024.
// path_realpath, watch_next, path_probe, virtual /etc/machine-id, and advisory file locks:
// 18,756 B (18.32 KiB) gzip. Allow headroom to catch accidental growth.
export const CORE_BUDGET_BYTES = 19_500;
// Guest WASI adapter (`vfs/wasi/adapter.ts`): 10,920 B (10.66 KiB) gzip (Spec §13 ceiling: 12 KiB).
const VFS_GUEST_BUDGET_BYTES = 12_288;
// OPFS I/O sibling worker (`vfs/diskfs/opfs-io-worker.ts`): 3,677 B (3.59 KiB) gzip
// (Spec §13 ceiling: 10 KiB).
const VFS_OPFS_WORKER_BUDGET_BYTES = 10_240;
// Dedicated kernel owner (`browser/fs-worker.ts`, full closure with IDB+OPFS+Spec §12 RPC):
// 117,874 B (115.11 KiB) gzip, down 25.0% from the legacy fs-worker (157,110 B, 153.43 KiB).
// Raised above the Spec §13 60 KiB hypothesis per AGENTS.md ("raise the budget… note the measured numbers").
const KERNEL_WORKER_BUDGET_BYTES = 128_000;
// Split-build kernel-worker flow rows (`kernelWorkerFlows`) are reported without budgets.
// Unique split-bundle persistent runtime union (browser/fs-worker + browser/shared-fs page
// mount/ownership bootstrap + vfs/wasi/adapter + vfs/diskfs/opfs-io-worker):
// 142,095 B (138.76 KiB) gzip across all emitted chunks.
const PERSISTENT_RUNTIME_UNION_BUDGET_BYTES = 155_000;
// Standalone `@waffle-os/runtime/workspaces` eager split entry (catalog list/inspect, no disk/archive):
// 73,783 B (72.05 KiB) gzip (Spec §13 ceiling: 80 KiB).
const WORKSPACES_EAGER_BUDGET_BYTES = 81_920;
// Standalone `@waffle-os/runtime/workspaces` split open scenario (eager + lazy idb-disk):
// 76,155 B (74.37 KiB) gzip (Spec §13 ceiling: 80 KiB).
const WORKSPACES_OPEN_BUDGET_BYTES = 81_920;
// Standalone `@waffle-os/runtime/workspaces` split export/import scenario (eager + idb-disk + archive):
// 86,087 B (84.07 KiB) gzip; ~9% headroom to catch accidental growth.
const WORKSPACES_EXPORT_IMPORT_BUDGET_BYTES = 94_000;
// Standalone `@waffle-os/runtime/workspaces` single-file closure (including lazy IDB + archive):
// 83,138 B (81.19 KiB) gzip; ~9% headroom to catch accidental growth.
const WORKSPACES_BUDGET_BYTES = 90_112;

export function checkCoreBudget(gzipBytes: number): void {
  if (gzipBytes > CORE_BUDGET_BYTES)
    throw new Error(
      `core exceeds ${CORE_BUDGET_BYTES} B gzip budget by ${gzipBytes - CORE_BUDGET_BYTES} B`,
    );
}

const PACKAGE_ROOT = resolve(import.meta.dir, "..");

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

interface SplitGraph {
  readonly totalGzip: number;
  /**
   * Gzip of every chunk statically reachable from the chunks that hold these source modules,
   * given relative to the package root.
   */
  readonly closureGzip: (modules: readonly string[]) => number;
}

async function splitGraph(entrypoints: readonly string[]): Promise<SplitGraph> {
  const result = await Bun.build({
    entrypoints: entrypoints.map((entry) => resolve(PACKAGE_ROOT, entry)),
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
  const chunkByModule = new Map<string, string>();
  for (const [key, output] of Object.entries(outputs)) {
    for (const input of Object.keys(output.inputs)) chunkByModule.set(resolve(input), key);
  }
  const closureGzip = (modules: readonly string[]): number => {
    const queue = modules.map((module) => {
      const key = chunkByModule.get(resolve(PACKAGE_ROOT, module));
      if (key === undefined) throw new Error(`${module} is not in the ${entrypoints[0]} build`);
      return key;
    });
    const seen = new Set<string>();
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
  return { totalGzip, closureGzip };
}

function checkIndependentBundle(entrypoint: string, metadata: Bun.BuildOutput["metafile"]): void {
  if (!metadata) throw new Error(`Missing build metadata for ${entrypoint}`);
  const dependencies = Object.keys(metadata.inputs);
  const runtime = dependencies.filter((path) =>
    /(^|\/)(runtime\.ts|browser\/(process-broker|shared-fs)\.ts)$/.test(path),
  );
  if (runtime.length) throw new Error(`${entrypoint} loaded runtime owners: ${runtime.join(", ")}`);
}

// Source modules whose chunks a kernel-worker flow loads. A flow row is the gzip of every chunk
// statically reachable from those chunks, so moving a module behind `import()` moves its bytes
// out of the flows that do not load it without editing this table.
const KERNEL_WORKER = "browser/fs-worker.ts";
const IDB_DISK = "vfs/diskfs/idb-disk.ts";
const OPFS_DISK = "vfs/diskfs/opfs-disk.ts";
// Spec §12 rooted handles and views: Sprockt's `RootedFilesystem` opens one at startup.
const FIRST_ROOT = ["vfs/public/handles.ts", "vfs/ownership/runtime-view.ts"];
// The guest syscall service, loaded once a process runs.
const FIRST_GUEST = [
  "vfs/kernel/process-table.ts",
  "vfs/transport/kernel-dispatcher.ts",
  "vfs/worker/socket-scopes.ts",
];

interface KernelWorkerBackendFlows {
  /** Kernel worker for a page that opens storage and runs no process. */
  readonly pageOnly: number;
  readonly firstRoot: number;
  readonly firstGuest: number;
  /** First-guest worker + `browser/shared-fs.ts` page code + guest adapter, each built alone. */
  readonly installUnion: number;
}

export interface KernelWorkerFlows {
  readonly idb: KernelWorkerBackendFlows;
  readonly opfs: KernelWorkerBackendFlows;
  /** Every chunk the kernel-worker split build emits. */
  readonly totalEmitted: number;
}

export async function kernelWorkerFlows(): Promise<KernelWorkerFlows> {
  const [worker, pageGzip, guestAdapterGzip] = await Promise.all([
    splitGraph([KERNEL_WORKER]),
    bundle(resolve(PACKAGE_ROOT, "browser/shared-fs.ts")),
    bundle(resolve(PACKAGE_ROOT, "vfs/wasi/adapter.ts")),
  ]);
  const backend = (disk: string): KernelWorkerBackendFlows => {
    const pageOnly = [KERNEL_WORKER, disk];
    const firstGuest = worker.closureGzip(pageOnly.concat(FIRST_GUEST));
    return {
      pageOnly: worker.closureGzip(pageOnly),
      firstRoot: worker.closureGzip(pageOnly.concat(FIRST_ROOT)),
      firstGuest,
      installUnion: firstGuest + pageGzip + guestAdapterGzip,
    };
  };
  return { idb: backend(IDB_DISK), opfs: backend(OPFS_DISK), totalEmitted: worker.totalGzip };
}

export async function runtimeSize(): Promise<{
  coreGzip: number;
  fsGzip: number;
  opfsWorkerGzip: number;
  kernelWorkerGzip: number;
  kernelWorkerFlowsGzip: KernelWorkerFlows;
  persistentRuntimeUnionGzip: number;
  procGzip: number;
  workspacesEagerGzip: number;
  workspacesOpenGzip: number;
  workspacesExportImportGzip: number;
  workspacesGzip: number;
  previewServiceWorkerGzip: number;
}> {
  const root = PACKAGE_ROOT;
  const [
    coreGzip,
    fsGzip,
    opfsWorkerGzip,
    kernelWorkerGzip,
    kernelWorkerFlowsGzip,
    persistentUnion,
    procGzip,
    workspacesGraph,
    workspacesGzip,
    previewServiceWorkerGzip,
  ] = await Promise.all([
    bundle(resolve(root, "core/index.ts")),
    bundle(resolve(root, "vfs/wasi/adapter.ts")),
    bundle(resolve(root, "vfs/diskfs/opfs-io-worker.ts")),
    bundle(resolve(root, KERNEL_WORKER)),
    kernelWorkerFlows(),
    splitGraph([
      KERNEL_WORKER,
      "browser/shared-fs.ts",
      "vfs/wasi/adapter.ts",
      "vfs/diskfs/opfs-io-worker.ts",
    ]),
    bundle(resolve(root, "proc/index.ts")),
    splitGraph(["workspaces.ts"]),
    bundle(resolve(root, "workspaces.ts"), true),
    bundle(resolve(root, "preview/sw.ts"), true),
  ]);
  const persistentRuntimeUnionGzip = persistentUnion.totalGzip;
  const workspacesEagerGzip = workspacesGraph.closureGzip(["workspaces.ts"]);
  const workspacesOpenGzip = workspacesGraph.closureGzip(["workspaces.ts", IDB_DISK]);
  const workspacesExportImportGzip = workspacesGraph.totalGzip;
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
    kernelWorkerFlowsGzip,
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
