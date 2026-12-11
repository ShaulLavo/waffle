import type { Runtime } from "../../runtime.js"
import { publishHostSpawn } from "../../proc/owner/host-spawn.js"
import type { SupervisedHost } from "../support/process-host.js"
import { pageRootClient } from "./page-root-client.js"

/**
 * Register `/app` on a test adapter that launches with `launch`, then spawn it through the process
 * owner as the only child of a page runtime root. `host` is the runtime's injected process host,
 * and the runtime needs a process-owner Worker. Resolves once the page admitted the child, before
 * its start settles, with that start as `starting`.
 */
export async function startApp(
  runtime: Runtime,
  host: SupervisedHost,
  launch: Parameters<Runtime["registerAdapter"]>[1],
): Promise<{ readonly starting: Promise<void> }> {
  runtime.registerAdapter("test", launch)
  runtime.registerProgram("/app", {
    adapter: "test",
    module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
    cooperative: true,
  })
  const supervisor = await host.supervisor(runtime)
  const service = await runtime.processes()
  const page = pageRootClient(runtime)
  await service.adoptRuntimeRoot(page.root, { memory: [] })
  const child = await publishHostSpawn(page.connect(service), page.root.pid, {
    executable: "/app",
    argv: [],
    env: {},
    cwd: "/",
    job: 0,
    fds: [],
  })
  await service.admitted(child)
  return { starting: supervisor.start(child) }
}
