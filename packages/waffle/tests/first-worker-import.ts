import * as observations from "../proc/observation.js"
import * as memoryControls from "../memory/control.js"
import {
  bindImportedMemory,
  createWorkerMemorySampler,
  startStep,
} from "../browser/worker/memory.js"
import * as workerProcessBindings from "../browser/worker/process-bindings.js"
import * as workerCompletion from "../browser/worker/completion.js"
import { loadRelays } from "../browser/worker/relays.js"
import { RuntimeWorkerSignal } from "../browser/worker/contracts.js"
import * as workerForkController from "../browser/worker/fork-controller.js"
import * as jobStopHelpers from "../browser/worker/job-stop.js"
import { fatalInterrupt } from "../interrupt/check.js"
import { defaultSignalTerminates, signalPending, stopsByDefault } from "../proc/signals.js"
import { closeDiscardedStdio, ownedStreams } from "../browser/worker/stdio.js"
import { imageSignalClaim } from "../browser/worker/thread-entry.js"
import { claimBootstrap } from "../core/control/bootstrap-claim.ts"
import { ProcessReplaced } from "../proc/exec.js"
import { ExecutionUnwind } from "../core/unwind.js"
import { directoryState, isCollectedProcess, wakeDirectory } from "../proc/directory.js"
import { memoryPublisher } from "../proc/directory/memory-pages.js"
import * as processIntrinsics from "../proc/intrinsics.ts"
import { controlLoad, controlWait } from "../proc/control.js"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import { WasiExit } from "../core/wasi.js"
import { isVfsIdentityRevoked, revokeVfsIdentity } from "../vfs/runtime-bridge.js"
import {
  claimOutcome,
  outcomeWord,
  processOutcome,
  readOutcome,
  markStarted,
  reviveOutcome,
  waitStatus,
} from "../proc/outcome.js"
import { awaitWorkerLifetime, startWorkerLifetime } from "../core/worker-exit-lock.js"
import { ExecutableFormatError, startFailure } from "../proc/start-failure.js"
import { ProcessExitKind } from "../proc/types.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { describeStartError } from "../proc/start-diagnostic.ts"
import type {
  RuntimeWorkerRequest,
  RuntimeWorkerMessage,
  WorkerExecutor,
} from "../browser/worker.js"

const workerSource = new URL("../browser/worker.ts", import.meta.url)
// Only worker-client fails; the bootstrap's other lazy imports load the real modules. Rewriting
// after transpiling leaves type-only import() references out of it.
const source = new Bun.Transpiler({ loader: "ts" })
  .transformSync(
    readFileSync(workerSource, "utf8")
      .replace(/^import\s+[\s\S]*?["'][^"'\n]+["'];?[ \t]*\r?\n/gm, "")
      .replace(/^export \{[^}]*\} from [^\n]+\r?\n/gm, "")
      .replace(/^export /gm, ""),
  )
  .replace(/import\("(\.\.?\/[^"]+)"\)/g, (_, specifier: string) =>
    specifier === "../proc/worker-client.js"
      ? "loadRuntime()"
      : `loadModule(${JSON.stringify(specifier)})`,
  )
  .concat("\nglobalThis.runBootstrap = bootstrap;\n")

export async function failFirstWorkerImport(
  request: RuntimeWorkerRequest,
  postMessage: (message: RuntimeWorkerMessage) => void,
) {
  let restoreControls: (() => void) | undefined
  const context = {
    ...memoryControls,
    ...observations,
    installSharedControlAllocator(allocate: (length: number) => SharedArrayBuffer) {
      restoreControls = memoryControls.installSharedControlAllocator(allocate)
      return restoreControls
    },
    ...processIntrinsics,
    ...workerProcessBindings,
    ...workerCompletion,
    loadRelays,
    RuntimeWorkerSignal,
    ...workerForkController,
    ...jobStopHelpers,
    fatalInterrupt,
    defaultSignalTerminates,
    signalPending,
    stopsByDefault,
    createWorkerMemorySampler,
    startStep,
    claimBootstrap,
    bindImportedMemory,
    closeDiscardedStdio,
    ownedStreams,
    performance,
    AbortController,
    Error,
    SharedArrayBuffer,
    Int32Array,
    BigInt64Array,
    Atomics,
    TextEncoder,
    directoryState,
    memoryPublisher,
    isCollectedProcess,
    wakeDirectory,
    controlLoad,
    controlWait,
    ExecutionUnwind,
    ProcessReplaced,
    WasiExit,
    sharedRevoked: isVfsIdentityRevoked,
    isRevoked: isVfsIdentityRevoked,
    revokeFilesystem: revokeVfsIdentity,
    claimOutcome,
    outcomeWord,
    processOutcome,
    readOutcome,
    markStarted,
    reviveOutcome,
    waitStatus,
    ExecutableFormatError,
    startFailure,
    ProcessExitKind,
    imageSignalClaim,
    WorkerMessageType,
    describeStartError,
    startWorkerLifetime,
    awaitWorkerLifetime,
    FilesystemClient: class {
      connection = request.filesystem
      // The first import fails before any descriptor is adopted.
      relayedEndpoints() {
        return Promise.resolve(() => {})
      }
      dispose() {
        request.filesystem.port.close()
      }
    },
    loadModule: (specifier: string) => import(new URL(specifier, workerSource).href),
    loadRuntime: async () => {
      throw new Error("first worker-client import rejected")
    },
    runBootstrap: undefined as unknown as (
      request: RuntimeWorkerRequest,
      executor: WorkerExecutor,
      host: object,
    ) => Promise<void>,
  }
  runInNewContext(source, context)
  try {
    await context.runBootstrap(
      request,
      {
        run() {
          throw new Error("must not execute")
        },
      },
      { crossOriginIsolated: true, postMessage },
    )
  } finally {
    restoreControls?.()
  }
}
