import { InterruptWord } from "./fixtures/interrupt-browser-loops"
import {
  InterruptWorkerReply,
  type InterruptWorkerRequest,
  type InterruptWorkerResponse,
  type WasiRun,
} from "./fixtures/interrupt-worker-protocol"
import type { SharedFilesystem } from "../browser/shared-fs"

export const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
export async function until(
  condition: () => boolean,
  label: string,
  timeout = 5000,
): Promise<void> {
  const deadline = performance.now() + timeout
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`${label} timed out`)
    await pause(2)
  }
}
interface OwnedWorker {
  worker: Worker
  words?: Int32Array
  settled: boolean
  rescueTimer?: ReturnType<typeof setTimeout>
}
const workers = new Set<OwnedWorker>()
export function ownInterruptWorker(words?: Int32Array): OwnedWorker {
  const owned: OwnedWorker = {
    worker: new Worker("/interrupt-browser-worker.js", { type: "module" }),
    words,
    settled: false,
  }
  workers.add(owned)
  // Independent of any rewriter/worker callback. Rescue NEVER counts as interrupt success.
  if (words)
    owned.rescueTimer = setTimeout(() => Atomics.store(words, InterruptWord.rescue, 1), 10_000)
  return owned
}
export async function releaseInterruptWorker(owned: OwnedWorker): Promise<void> {
  if (owned.rescueTimer) clearTimeout(owned.rescueTimer)
  if (owned.words) {
    Atomics.store(owned.words, InterruptWord.rescue, 1)
    // Give the original, host-call-free rescue a chance before Safari terminate().
    await until(() => owned.settled, "rescue acknowledgement", 1000).catch(() => undefined)
  }
  owned.worker.terminate()
  workers.delete(owned)
}
export async function cleanInterruptWorkers(): Promise<void> {
  // Publish every rescue first; never await one while another stays in an infinite loop.
  for (const owned of workers) if (owned.words) Atomics.store(owned.words, InterruptWord.rescue, 1)
  await Promise.all(Array.from(workers, releaseInterruptWorker))
}
if (typeof addEventListener === "function")
  addEventListener("pagehide", () => {
    for (const owned of workers) {
      if (owned.words) Atomics.store(owned.words, InterruptWord.rescue, 1)
      owned.worker.terminate()
    }
  })

/**
 * Runs a WASI program to completion in an owned interrupt worker, on a lane forked from the page's
 * filesystem. WASI calls block on the kernel, which a page's main thread is not allowed to do.
 */
export async function runWasiWorker(
  filesystem: SharedFilesystem,
  request: {
    module: WebAssembly.Module
    args: readonly string[]
    env: Record<string, string>
    /** The spike rewriter's interrupt word; a fresh unset word when absent. */
    interrupt?: Int32Array
  },
  timeout: number,
): Promise<WasiRun> {
  const owned = ownInterruptWorker()
  try {
    return await new Promise<WasiRun>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`${request.args[0]} timed out`)), timeout)
      owned.worker.onmessage = ({ data }: MessageEvent<InterruptWorkerResponse>) => {
        clearTimeout(deadline)
        owned.settled = true
        if (data.kind === InterruptWorkerReply.exited) resolve(data)
        else reject(new Error("error" in data ? data.error : `unexpected WASI reply ${data.kind}`))
      }
      owned.worker.onerror = (event) => {
        event.preventDefault()
        clearTimeout(deadline)
        owned.settled = true
        reject(new Error(event.message))
      }
      try {
        const lane = filesystem.fork()
        owned.worker.postMessage(
          {
            kind: "wasi",
            ...request,
            interrupt:
              request.interrupt ??
              new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)),
            filesystem: lane,
          } satisfies InterruptWorkerRequest,
          [lane.port],
        )
      } catch (error) {
        clearTimeout(deadline)
        reject(error)
      }
    })
  } finally {
    await releaseInterruptWorker(owned)
  }
}
