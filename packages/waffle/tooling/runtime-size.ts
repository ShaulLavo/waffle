import { gzipSync } from "node:zlib";
import { relative, resolve } from "node:path";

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
// 117,537 B (114.78 KiB) gzip, down 25.2% from the legacy fs-worker (157,110 B, 153.43 KiB).
// Raised above the Spec §13 60 KiB hypothesis per AGENTS.md ("raise the budget… note the measured numbers");
// ~5% headroom to catch accidental growth.
const KERNEL_WORKER_BUDGET_BYTES = 124_000;
// Split-build kernel-worker flow rows (`kernelWorkerFlows`) are reported without budgets.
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

// Split builds use the same flags as `bundle()` plus code splitting:
// `Bun.build({ target: "browser", format: "esm", minify: true, splitting: true, metafile: true })`,
// and every emitted `.js` chunk is measured with gzip level 9.
export interface SplitGraph {
  /** Gzip of every chunk the build emits. */
  readonly totalGzip: number;
  /**
   * Chunks loaded by the first entry point plus the named dynamic imports: the static
   * (`import-statement`) closure of the entry chunk and of each output whose metafile
   * `entryPoint` is a named module. A module that is already in the entry's static closure adds
   * nothing. Any other module throws, because the worker never imports it by name.
   */
  readonly flowChunks: (dynamicImports: readonly string[]) => ReadonlySet<string>;
  /** Gzip of a set of chunks; each chunk counts once. */
  readonly gzip: (chunks: ReadonlySet<string>) => number;
  /** Source modules bundled into a chunk, relative to the build root. */
  readonly inputs: (chunk: string) => readonly string[];
}

/** Build `entrypoints` (relative to `root`) with code splitting and index the metafile. */
export async function splitGraph(
  entrypoints: readonly string[],
  root = PACKAGE_ROOT,
): Promise<SplitGraph> {
  const result = await Bun.build({
    entrypoints: entrypoints.map((entry) => resolve(root, entry)),
    target: "browser",
    format: "esm",
    minify: true,
    splitting: true,
    metafile: true,
  });
  if (!result.success || !result.metafile) throw new Error(result.logs.map(String).join("\n"));
  const outputs = result.metafile.outputs;
  const gzipByChunk = new Map<string, number>();
  let totalGzip = 0;
  for (const output of result.outputs) {
    if (!output.path.endsWith(".js")) continue;
    const gz = gzipSync(Buffer.from(await output.arrayBuffer()), { level: 9 }).length;
    totalGzip += gz;
    gzipByChunk.set(output.path, gz);
    gzipByChunk.set(output.path.replace(/^\.\//, ""), gz);
  }
  const relativeToRoot = (path: string) => relative(root, resolve(path));
  const chunkByEntry = new Map<string, string>();
  const chunkByModule = new Map<string, string>();
  for (const [key, output] of Object.entries(outputs)) {
    if (output.entryPoint) chunkByEntry.set(relativeToRoot(output.entryPoint), key);
    for (const input of Object.keys(output.inputs)) chunkByModule.set(relativeToRoot(input), key);
  }
  const staticClosure = (seeds: readonly string[]): Set<string> => {
    const seen = new Set<string>();
    const queue = seeds.slice();
    while (queue.length > 0) {
      const key = queue.pop()!;
      if (seen.has(key)) continue;
      seen.add(key);
      for (const imp of outputs[key]?.imports ?? []) {
        if (imp.kind === "import-statement" && outputs[imp.path] !== undefined)
          queue.push(imp.path);
      }
    }
    return seen;
  };
  const entry = entrypoints[0]!;
  const entryChunk = chunkByEntry.get(entry);
  if (entryChunk === undefined) throw new Error(`${entry} has no entry chunk`);
  const eager = staticClosure([entryChunk]);
  const flowChunks = (dynamicImports: readonly string[]): ReadonlySet<string> => {
    const seeds = [entryChunk];
    for (const module of dynamicImports) {
      const chunk = chunkByEntry.get(module);
      if (chunk !== undefined) {
        seeds.push(chunk);
        continue;
      }
      const holder = chunkByModule.get(module);
      if (holder === undefined || !eager.has(holder))
        throw new Error(`${module} is neither eager nor a dynamic entry of the ${entry} build`);
    }
    return staticClosure(seeds);
  };
  const gzip = (chunks: ReadonlySet<string>): number => {
    let sum = 0;
    for (const chunk of chunks) sum += gzipByChunk.get(chunk) ?? 0;
    return sum;
  };
  const inputs = (chunk: string): readonly string[] =>
    Object.keys(outputs[chunk]?.inputs ?? {}).map(relativeToRoot);
  return { totalGzip, flowChunks, gzip, inputs };
}

function checkIndependentBundle(entrypoint: string, metadata: Bun.BuildOutput["metafile"]): void {
  if (!metadata) throw new Error(`Missing build metadata for ${entrypoint}`);
  const dependencies = Object.keys(metadata.inputs);
  const runtime = dependencies.filter((path) =>
    /(^|\/)(runtime\.ts|browser\/(process-broker|shared-fs)\.ts)$/.test(path),
  );
  if (runtime.length) throw new Error(`${entrypoint} loaded runtime owners: ${runtime.join(", ")}`);
}

// The modules each kernel-worker request passes to `import()`. A row is the static closure of the
// worker entry plus those dynamic entries (see `SplitGraph.flowChunks`). A module the worker
// still bundles eagerly adds nothing, so making it lazy moves its bytes into the rows that load
// it without editing this table. If a module here stops being an `import()` target, the tool
// throws until the table names the new target.
const KERNEL_WORKER = "browser/fs-worker.ts";
const IDB_DISK = "vfs/diskfs/idb-disk.ts";
const OPFS_DISK = "vfs/diskfs/opfs-disk.ts";
// The `rootOpen` request: `openPublicRoot` and `PublicRootedHandle`. Scoped views
// (`RuntimeViewHost`) belong to the separate `viewPort` request and are not in any row.
const FIRST_ROOT = ["vfs/public/handles.ts"];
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

/** Flow rows from the kernel-worker split build and the single-file page and adapter sizes. */
export function kernelWorkerFlows(
  worker: SplitGraph,
  singleFile: { readonly pageGzip: number; readonly guestAdapterGzip: number },
): KernelWorkerFlows {
  const row = (dynamicImports: readonly string[]) => worker.gzip(worker.flowChunks(dynamicImports));
  const backend = (disk: string): KernelWorkerBackendFlows => {
    const firstGuest = row(FIRST_GUEST.concat(disk));
    return {
      pageOnly: row([disk]),
      firstRoot: row(FIRST_ROOT.concat(disk)),
      firstGuest,
      installUnion: firstGuest + singleFile.pageGzip + singleFile.guestAdapterGzip,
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
    kernelWorkerGraph,
    pageGzip,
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
    splitGraph([KERNEL_WORKER]),
    bundle(resolve(root, "browser/shared-fs.ts")),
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
  const kernelWorkerFlowsGzip = kernelWorkerFlows(kernelWorkerGraph, {
    pageGzip,
    guestAdapterGzip: fsGzip,
  });
  const persistentRuntimeUnionGzip = persistentUnion.totalGzip;
  const workspacesEagerGzip = workspacesGraph.gzip(workspacesGraph.flowChunks([]));
  const workspacesOpenGzip = workspacesGraph.gzip(workspacesGraph.flowChunks([IDB_DISK]));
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
