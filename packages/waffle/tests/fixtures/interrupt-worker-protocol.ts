import type { VfsConnection } from "../../vfs/runtime-bridge"
import type { InterruptShape } from "./interrupt-browser-loops"

/** Messages between the page and the interrupt fixture worker. Free of side effects, so the page
 * can import the reply kinds without loading the worker's message handler.
 */
export type InterruptWorkerRequest =
  | {
      kind: "loop"
      module: WebAssembly.Module
      memory: WebAssembly.Memory
      shape: InterruptShape
      /** Serialized with `serializeOutcome`: a process's `OutcomeCell` does not survive cloning. */
      outcome: import("../../proc/outcome.js").OutcomeTransfer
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
export const InterruptWorkerReply = {
  running: "running",
  returned: "returned",
  trapped: "trapped",
  exited: "exited",
  error: "error",
} as const
export type InterruptWorkerResponse =
  | { kind: typeof InterruptWorkerReply.running }
  | { kind: typeof InterruptWorkerReply.returned }
  | { kind: typeof InterruptWorkerReply.trapped; error: string; rescue: number }
  | ({ kind: typeof InterruptWorkerReply.exited } & WasiRun)
  | { kind: typeof InterruptWorkerReply.error; error: string }
