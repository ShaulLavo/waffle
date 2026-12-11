import wabt from "wabt"
import { createRuntime, type Runtime } from "../../runtime.js"

/** Compile a WAT guest, which may use shared memory and the bulk memory instructions. */
export async function compileWat(name: string, wat: string): Promise<Uint8Array<ArrayBuffer>> {
  const compiler = await wabt()
  const parsed = compiler.parseWat(name, wat, { threads: true, bulk_memory: true })
  try {
    return new Uint8Array(parsed.toBinary({ log: false }).buffer.slice(0))
  } finally {
    parsed.destroy()
  }
}

/** A memory-backed runtime whose `preview1` adapter runs each program in the preview1 guest Worker. */
export function createPreview1Runtime(): Runtime {
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: {
      fs: new URL("../../browser/fs-worker.ts", import.meta.url),
      processOwner: new URL("../../browser/process-owner-worker.ts", import.meta.url),
    },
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
