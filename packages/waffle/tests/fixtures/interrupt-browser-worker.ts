import { fatalInterrupt } from "../../interrupt/check"
import { reviveOutcome } from "../../proc/outcome"
import { Wasi } from "../../core/wasi"
import { VfsRuntimeClient } from "../../vfs/runtime-bridge"
import { InterruptWord } from "./interrupt-browser-loops"
import {
  InterruptWorkerReply,
  type InterruptWorkerRequest,
  type InterruptWorkerResponse,
} from "./interrupt-worker-protocol"

const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<InterruptWorkerRequest>) => void
  postMessage(message: InterruptWorkerResponse): void
}
scope.onmessage = ({ data }: MessageEvent<InterruptWorkerRequest>) => {
  if (data.kind === "loop") {
    const words = new Int32Array(data.memory.buffer)
    try {
      const outcome = reviveOutcome(data.outcome)
      const instance = new WebAssembly.Instance(data.module, {
        env: { memory: data.memory },
        runtime_proc: { __waffle_fatal: () => fatalInterrupt(outcome) },
      })
      scope.postMessage({ kind: InterruptWorkerReply.running })
      ;(instance.exports[data.shape] as () => void)()
      Atomics.store(words, InterruptWord.returned, 1)
      scope.postMessage({ kind: InterruptWorkerReply.returned })
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) {
        Atomics.store(words, InterruptWord.trapped, 1)
        scope.postMessage({
          kind: InterruptWorkerReply.trapped,
          error: String(error),
          rescue: Atomics.load(words, InterruptWord.rescue),
        })
      } else scope.postMessage({ kind: InterruptWorkerReply.error, error: String(error) })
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
    scope.postMessage({ kind: InterruptWorkerReply.exited, ms, code, stdout, stderr })
  } catch (error) {
    scope.postMessage({
      kind: InterruptWorkerReply.error,
      error: error instanceof Error ? (error.stack ?? String(error)) : String(error),
    })
  } finally {
    fs.dispose()
  }
}
