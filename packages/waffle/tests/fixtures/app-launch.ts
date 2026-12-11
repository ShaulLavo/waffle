import type { Runtime } from "../../runtime.js"
import type { SupervisedHost } from "../support/process-host.js"
import { adoptPageRoot } from "../support/page-root.js"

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
  const root = await adoptPageRoot(runtime)
  const child = await root.spawn({ executable: "/app" })
  return { starting: supervisor.start(child) }
}
