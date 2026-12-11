import type { Runtime } from "../../runtime.js";
import type { SupervisedHost } from "../support/process-host.js";

/**
 * Register `/app` on a test adapter that launches with `launch`, then start it as the only child of
 * a new root on `host`, the runtime's injected process host. Resolves before the start settles,
 * with that start as `starting`.
 */
export async function startApp(
  runtime: Runtime,
  host: SupervisedHost,
  launch: Parameters<Runtime["registerAdapter"]>[1],
): Promise<{ readonly starting: Promise<void> }> {
  runtime.registerAdapter("test", launch);
  runtime.registerProgram("/app", {
    adapter: "test",
    module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
    cooperative: true,
  });
  const supervisor = await host.supervisor(runtime);
  const root = supervisor.createRoot();
  const child = supervisor.reserveSpawn(root, {
    executable: "/app",
    argv: [],
    env: {},
    cwd: "/",
    job: 0,
    fds: [],
  });
  return { starting: supervisor.start(child) };
}
