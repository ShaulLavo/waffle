import { expect } from "bun:test";
import type { VfsEngine } from "../../vfs/engine.js";
import type { FsContextTable } from "../../vfs/kernel/process-table.js";
import { VfsKernelWorkerHost } from "../../vfs/worker/kernel-worker.js";
import type { KernelWorkerRequest, KernelWorkerResponse } from "../../vfs/worker/protocol.js";

/** A kernel request without its `id`, which `call` assigns. */
export type KernelRequestBody = KernelWorkerRequest extends infer R
  ? R extends { readonly id: number }
    ? Omit<R, "id">
    : never
  : never;

/** A filesystem kernel host with tmpfs at `/` and procfs at `/proc`, disposed by `cleanup`. */
export async function procfsKernelHost(cleanup: (() => unknown)[]) {
  const host = new VfsKernelWorkerHost();
  let next = 1;
  const call = async (body: KernelRequestBody): Promise<KernelWorkerResponse> =>
    (await host.handleRequest({ ...body, id: next++ } as KernelWorkerRequest)).response;
  const init = await call({
    type: "init",
    config: {
      mounts: [
        { at: "/", type: "tmpfs", rootMode: 0o755 },
        { at: "/proc", type: "procfs", createMountPoint: true },
      ],
    },
  });
  expect(init.ok).toBe(true);
  cleanup.push(() => host.handleRequest({ id: 0, type: "dispose" }));
  const table = Reflect.get(host, "processTable") as FsContextTable;
  const engine = Reflect.get(host, "engine") as VfsEngine;
  return { host, call, table, engine };
}
