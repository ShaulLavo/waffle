import wabt from "wabt"
import { createRuntime, type Runtime } from "../../runtime.js"

/** The wabt feature flags `parseWat` takes; wabt does not export their type. */
type WatFeatures = Parameters<Awaited<ReturnType<typeof wabt>>["parseWat"]>[2]

/** A memory-backed runtime whose `preview1` adapter runs each program in the preview1 guest Worker. */
export function preview1Runtime(): Runtime {
  const runtime = createRuntime({
    workers: {
      fs: new URL("../../browser/fs-worker.ts", import.meta.url),
      processOwner: new URL("../../browser/process-owner-worker.ts", import.meta.url),
    },
    filesystem: { storage: "memory" },
  })
  runtime.registerAdapter("preview1", (context, service) =>
    service.launchWorker(context, {
      worker: new URL("../../browser/preview1-worker.ts", import.meta.url).href,
      request: {
        module: context.module,
        args: context.request.argv,
        env: context.request.env,
        interruptible: context.interruptible,
      },
    }),
  )
  return runtime
}

/** Compile a WAT guest to a module binary. */
export async function compileWat(
  name: string,
  wat: string,
  features: WatFeatures = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const compiler = await wabt()
  const module = compiler.parseWat(name, wat, features)
  try {
    return new Uint8Array(module.toBinary({}).buffer)
  } finally {
    module.destroy()
  }
}
