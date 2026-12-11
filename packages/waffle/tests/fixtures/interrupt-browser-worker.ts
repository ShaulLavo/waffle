import { fatalInterrupt } from "../../interrupt/check"
import { Wasi } from "../../core/wasi"
import { VfsRuntimeClient, type VfsConnection } from "../../vfs/runtime-bridge"
import { InterruptWord, type InterruptShape } from "./interrupt-browser-loops"

export type InterruptWorkerRequest =
  | {
      kind: "loop"
      module: WebAssembly.Module
      memory: WebAssembly.Memory
      shape: InterruptShape
      interrupt: import("../../proc/control.js").ControlCells
      outcome: import("../../proc/outcome.js").OutcomeWord
    }
  | {
      kind: "wasi"
      module: WebAssembly.Module
      args: readonly string[]
      env: Record<string, string>
      interrupt: Int32Array
      /** Page-prepared kernel lane holding the program's files. The page reads any output files. */
      filesystem: VfsConnection
    }
export interface WasiRun {
  ms: number
  code: number
  stdout: string
  stderr: string
}
export interface BunBuildSample extends WasiRun {
  outputBytes: number
  checksum: number
}
const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<InterruptWorkerRequest>) => void
  postMessage(message: unknown): void
}
scope.onmessage = ({ data }: MessageEvent<InterruptWorkerRequest>) => {
  if (data.kind === "loop") {
    const words = new Int32Array(data.memory.buffer)
    try {
      const instance = new WebAssembly.Instance(data.module, {
        env: { memory: data.memory },
        runtime_proc: { __waffle_fatal: () => fatalInterrupt(data.outcome) },
      })
      scope.postMessage({ kind: "running" })
      ;(instance.exports[data.shape] as () => void)()
      Atomics.store(words, InterruptWord.returned, 1)
      scope.postMessage({ kind: "returned" })
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) {
        Atomics.store(words, InterruptWord.trapped, 1)
        scope.postMessage({
          kind: "trapped",
          error: String(error),
          rescue: Atomics.load(words, InterruptWord.rescue),
        })
      } else scope.postMessage({ kind: "error", error: String(error) })
    }
    return
  }
  const fs = new VfsRuntimeClient(data.filesystem)
  try {
    let stdout = "",
      stderr = ""
    const sleeper = new Int32Array(new SharedArrayBuffer(4))
    const interrupted = () => Atomics.load(data.interrupt, 0)
    const wasi = new Wasi({
      args: data.args,
      env: data.env,
      fs,
      preopens: { "/": "/" },
      // The spike rewriter imports `interrupted`; the production rewriter imports `__waffle_fatal`.
      namespaces: {
        runtime_proc: { interrupted, __waffle_fatal: () => 0 },
        __interrupt: { interrupted },
      },
      sleep: (ms) => {
        Atomics.wait(sleeper, 0, 0, ms)
      },
      stdout: (bytes) => {
        stdout += new TextDecoder().decode(bytes)
      },
      stderr: (bytes) => {
        stderr += new TextDecoder().decode(bytes)
      },
    })
    const instance = new WebAssembly.Instance(data.module, wasi.imports(data.module))
    const started = performance.now(),
      code = wasi.start(instance),
      ms = performance.now() - started
    scope.postMessage({ kind: "exited", ms, code, stdout, stderr } satisfies WasiRun & {
      kind: string
    })
  } catch (error) {
    scope.postMessage({
      kind: "error",
      error: error instanceof Error ? error.stack : String(error),
    })
  } finally {
    fs.dispose()
  }
}
