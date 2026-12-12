import type { Wasi } from "../../core/index.js"
import { awaitThreadEnter } from "../../core/control/park-lane.ts"
import { WasiThreads } from "../../memory/wasm-format.ts"
import { SignalClaim } from "../../proc/signals.js"
import type { WorkerProcessClient } from "../../proc/worker-client.js"
import type { ThreadEntry, WorkerResult } from "./contracts.js"

// The front-end half of wasi-threads on the default launcher: the `thread-spawn` import every
// image of a threaded process gets, and the entry a secondary thread image runs in place of
// `_start`.

/**
 * The `wasi` namespace for a module that imports `wasi.thread-spawn`, or undefined. The import
 * asks the process owner for a thread and blocks until its image ran its start section; it
 * returns the thread id or a negated errno, as wasi-threads specifies.
 */
export function threadSpawnNamespace(
  module: WebAssembly.Module,
  client: () => WorkerProcessClient | null,
): WebAssembly.Imports | undefined {
  const spawns = WebAssembly.Module.imports(module).some(
    (entry) => entry.module === WasiThreads.Module && entry.name === WasiThreads.Spawn,
  )
  if (!spawns) return undefined
  const spawn = (startArg: number): number => {
    const process = client()
    if (!process) throw new TypeError("thread-spawn requires a runtime process")
    return process.threadSpawn(startArg)
  }
  return { [WasiThreads.Module]: { [WasiThreads.Spawn]: spawn } }
}

/** The executor's namespaces with the `thread-spawn` namespace added, which none may replace. */
export function withThreadSpawn(
  namespaces: WebAssembly.Imports | undefined,
  thread: WebAssembly.Imports | undefined,
): WebAssembly.Imports | undefined {
  if (!thread) return namespaces
  if (namespaces && Object.hasOwn(namespaces, WasiThreads.Module))
    throw new TypeError("executor namespaces cannot serve wasi.thread-spawn")
  return { ...namespaces, ...thread }
}

/** A process's main image claims its catchable signals; a secondary thread image never does. */
export function imageSignalClaim(
  request: { readonly threadEntry?: ThreadEntry },
  member: boolean,
): SignalClaim {
  if (member) return SignalClaim.MEMBER
  return request.threadEntry ? SignalClaim.PROCESS_WIDE : SignalClaim.MAIN
}

export interface ThreadEntrySteps {
  readonly wasi: Wasi
  readonly instance: WebAssembly.Instance
  readonly entry: ThreadEntry
  readonly parkLane: SharedArrayBuffer
  /** Tell the page the start section ran; the owner answers the spawn and lets the image enter. */
  reportStarted(): void
  /** Polled while the image waits to enter; throws once the process is ending. */
  checkFatal(): void
  /** The image is about to run guest code of its own: from here a failure is the process's. */
  entering(): void
}

/**
 * Run a secondary thread image after instantiation: report the start, wait for the owner to let
 * it enter, then run `wasi_thread_start`. A return ends only this image; `proc_exit` is the
 * process's exit, as from any image.
 */
export function runThreadEntry(steps: ThreadEntrySteps): WorkerResult {
  steps.reportStarted()
  const stopped = () => {
    steps.checkFatal()
    return false
  }
  if (!awaitThreadEnter(steps.parkLane, stopped)) return { threadReturned: true }
  steps.entering()
  const exited = steps.wasi.enterThread(steps.instance, steps.entry.tid, steps.entry.startArg)
  return exited === null ? { threadReturned: true } : { code: exited }
}
