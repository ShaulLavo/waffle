import { expect } from "bun:test"
import type { VfsEngine } from "../../vfs/engine.js"
import type { FsContextTable } from "../../vfs/kernel/process-table.js"
import { VfsKernelWorkerHost } from "../../vfs/worker/kernel-worker.js"
import { procRows } from "../fixtures/proc-rows.js"
import type { KernelWorkerRequest, KernelWorkerResponse } from "../../vfs/worker/protocol.js"

/** A kernel request without its `id`, which `call` assigns. */
export type KernelRequestBody = KernelWorkerRequest extends infer R
  ? R extends { readonly id: number }
    ? Omit<R, "id">
    : never
  : never

/**
 * A filesystem kernel host with tmpfs at `/` and procfs at `/proc`, disposed by `cleanup`.
 * `memoryBytes` is the page's memory budget, as the page passes it at start.
 */
export async function procfsKernelHost(cleanup: (() => unknown)[], memoryBytes?: number) {
  const host = new VfsKernelWorkerHost()
  let next = 1
  const call = async (body: KernelRequestBody): Promise<KernelWorkerResponse> =>
    (await host.handleRequest({ ...body, id: next++ } as KernelWorkerRequest)).response
  const init = await call({
    type: "init",
    config: {
      mounts: [
        { at: "/", type: "tmpfs", rootMode: 0o755 },
        { at: "/proc", type: "procfs", createMountPoint: true },
      ],
      ...(memoryBytes === undefined ? {} : { memoryBytes }),
    },
  })
  expect(init.ok).toBe(true)
  cleanup.push(() => host.handleRequest({ id: 0, type: "dispose" }))
  const table = Reflect.get(host, "processTable") as FsContextTable
  const engine = Reflect.get(host, "engine") as VfsEngine
  return { host, call, table, engine }
}

type KernelCall = (body: KernelRequestBody) => Promise<KernelWorkerResponse>

/** Map rows for a root whose pid and context are both `root` into `/proc`, as adoption does. */
export async function mapProcRows(call: KernelCall, root: number) {
  const rows = procRows(root, root)
  expect((await call({ type: "setProcessDirectory", root, directory: rows.directory })).ok).toBe(
    true,
  )
  return rows
}

/** Reads a whole file as text through the kernel's `readFile` request. */
export function kernelText(call: KernelCall): (path: string) => Promise<string> {
  const decoder = new TextDecoder()
  return async (path) => {
    const response = await call({ type: "readFile", path })
    if (!response.ok) throw new Error(response.message)
    return decoder.decode(response.result as Uint8Array)
  }
}
