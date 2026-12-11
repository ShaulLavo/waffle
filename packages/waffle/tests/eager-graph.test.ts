import { expect, test } from "bun:test"
import { relative, resolve } from "node:path"
import { eagerFiles } from "../tooling/owners/graph.ts"

const root = resolve(import.meta.dir, "..")

// Modules that a split browser build loads before any dynamic import runs.
async function eagerInputs(entry: string): Promise<Set<string>> {
  const entryPath = resolve(root, entry)
  const built = await Bun.build({
    entrypoints: [entryPath],
    target: "browser",
    format: "esm",
    splitting: true,
    metafile: true,
  })
  expect(built.success).toBe(true)
  if (!built.metafile) throw new Error(`missing metadata for ${entry}`)
  const outputs = built.metafile.outputs
  const start = Object.keys(outputs).find((key) => {
    const source = outputs[key]?.entryPoint
    return source !== undefined && resolve(source) === entryPath
  })
  if (start === undefined) throw new Error(`missing entry output for ${entry}`)
  const seen = new Set<string>()
  const queue = [start]
  while (queue.length > 0) {
    const key = queue.shift()!
    if (seen.has(key)) continue
    seen.add(key)
    for (const next of outputs[key]?.imports ?? [])
      if (next.kind === "import-statement" && outputs[next.path] !== undefined)
        queue.push(next.path)
  }
  const inputs = new Set<string>()
  for (const key of seen)
    for (const input of Object.keys(outputs[key]?.inputs ?? {}))
      inputs.add(relative(root, resolve(input)))
  return inputs
}

// The VFS kernel, its drivers and its transport dispatcher run only inside the filesystem
// worker, which loads them statically so no module fetch starts after the worker has booted.
const filesystemWorkerOnly = [
  "vfs/engine.ts",
  "vfs/tmpfs.ts",
  "vfs/procfs.ts",
  "vfs/devfs.ts",
  "vfs/diskfs/engine.ts",
  "vfs/kernel/process-table.ts",
  "vfs/kernel/ofd.ts",
  "vfs/ofd.ts",
  "vfs/kernel/grant.ts",
  "vfs/kernel/endpoint-resource.ts",
  "vfs/kernel/endpoint-holds.ts",
  "vfs/kernel/endpoint-grant.ts",
  "vfs/kernel/readiness.ts",
  "vfs/permissions.ts",
  "vfs/transport/kernel-dispatcher.ts",
  "vfs/transport/kernel-ops-wasi.ts",
  "vfs/worker/kernel-worker.ts",
]

for (const entry of ["index.ts", "runtime.ts", "browser/worker.ts"]) {
  test(`${entry} loads no filesystem-worker module eagerly`, async () => {
    const inputs = await eagerInputs(entry)
    expect(inputs.has("vfs/transport/guest-client.ts")).toBe(true)
    for (const path of filesystemWorkerOnly) expect(inputs.has(path), path).toBe(false)
  })
}

// The kernel modules a process Worker may load, each with why. A value import of anything else
// under `vfs/kernel/` loads the kernel's tables into every process: move the value into a leaf
// module both sides import, or add the module here with its reason.
const processWorkerKernelModules = new Map([
  ["vfs/kernel/slot-table.ts", "the shared slot table a process reads its descriptors from"],
])

// The generated entry points load modules unbundled, so this walks source imports: a bundle
// would inline a kernel constant and hide the module the entry points still load.
test("a process Worker loads only the allowed kernel modules eagerly", () => {
  const eager = eagerFiles(["browser/worker.ts"], root)
  expect(eager.has("vfs/transport/guest-client.ts")).toBe(true)
  const named = (path: string) =>
    processWorkerKernelModules.has(path) ? path : `${path}, imported by ${eager.get(path)}`
  const kernel = Array.from(eager.keys())
    .filter((path) => path.startsWith("vfs/kernel/"))
    .toSorted()
    .map(named)
  expect(kernel).toEqual(Array.from(processWorkerKernelModules.keys()).toSorted())
  for (const path of filesystemWorkerOnly) expect(eager.has(path), named(path)).toBe(false)
})

test("the filesystem worker itself still loads every filesystem-worker module", async () => {
  const inputs = await eagerInputs("browser/fs-worker.ts")
  for (const path of filesystemWorkerOnly) expect(inputs.has(path), path).toBe(true)
})

test("workspace administration is independent of runtime and keeps storage engines lazy", async () => {
  const entry = "workspaces.ts"
  const eager = await eagerInputs(entry)
  // Catalog operations only need metadata and storage coordination.
  for (const path of [
    "vfs/engine.ts",
    "vfs/diskfs/engine.ts",
    "vfs/diskfs/idb-disk.ts",
    "vfs/diskfs/opfs-disk.ts",
    "vfs/archive/index.ts",
    "vfs/transport/kernel-dispatcher.ts",
    "vfs/worker/kernel-worker.ts",
  ])
    expect(eager.has(path), path).toBe(false)
  const built = await Bun.build({
    entrypoints: [resolve(root, entry)],
    target: "browser",
    metafile: true,
  })
  if (!built.success || !built.metafile) throw new Error("Could not build the workspace entry")
  const modules = Object.keys(built.metafile.inputs).map((path) => relative(root, resolve(path)))
  expect(modules).not.toContain("runtime.ts")
})
