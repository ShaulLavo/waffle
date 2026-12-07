import { join } from "node:path";
import { createRuntime } from "../runtime.js";

/** Run a compiled `test:libc` Wasm guest inside the real runtime, broker, and Workers. */
export async function runLibcGuestFixture(
  fixturesDir: string,
  wasmFile: string,
  programPath: string,
  limitBytes = 8192,
) {
  const source = new Uint8Array(await Bun.file(join(fixturesDir, wasmFile)).arrayBuffer());
  const runtime = createRuntime({
    workers: {
      fs: new URL("../browser/fs-worker.ts", import.meta.url),
      processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url),
    },
    filesystem: { storage: "memory" },
  });
  try {
    runtime.registerAdapter("libc", (context, service) =>
      service.launchWorker(context, {
        worker: new URL("../browser/preview1-worker.ts", import.meta.url).href,
        request: {
          module: context.module,
          args: context.request.argv,
          env: context.request.env,
          interruptible: context.interruptible,
        },
      }),
    );
    runtime.registerProgram(programPath, { adapter: "libc", source });
    await runtime.filesystem.writeFile(programPath, source, { mode: 0o755 });
    return await runtime.run(programPath, [], {
      stdout: { limitBytes },
      stderr: { limitBytes },
    });
  } finally {
    await runtime.dispose();
  }
}
