// A page runtime root whose children spawn through the process owner, as a guest's do.
import type { createRuntime } from "../../runtime.js"
import { publishHostSpawn } from "../../proc/owner/host-spawn.js"
import type { SpawnRequest } from "../../proc/types.js"
import { pageRootClient } from "../fixtures/page-root-client.js"

/** A spawn request whose unnamed fields default to no arguments, `/`, a new job and no fds. */
export type PageSpawn = Pick<SpawnRequest, "executable"> & Partial<SpawnRequest>

/** Adopts a fresh runtime root into `runtime`'s process service. */
export async function adoptPageRoot(runtime: ReturnType<typeof createRuntime>) {
  const service = await runtime.processes()
  const page = pageRootClient(runtime)
  await service.adoptRuntimeRoot(page.root, { memory: [] })
  const client = page.connect(service)
  const pid = page.root.pid
  /** The child's pid once the owner commits it; the page admits it separately. */
  const publish = (request: PageSpawn) =>
    publishHostSpawn(client, pid, { argv: [], env: {}, cwd: "/", job: 0, fds: [], ...request })
  return {
    pid,
    root: page.root,
    client,
    service,
    publish,
    /** The child's pid once the page admits it; its start has begun by then. */
    async spawn(request: PageSpawn) {
      const child = await publish(request)
      await service.admitted(child)
      return child
    },
  }
}
