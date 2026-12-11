import type { Stream, Wasi } from "../../core/index.js"
import { SetConstructor, arrayAppend, objectFreeze, setAdd, setHas } from "../../proc/intrinsics.ts"
import type { WorkerProcessTransport } from "../../proc/worker-client.js"
import { guardedStream } from "../guarded-stream.js"
import {
  attachTerminalOutput,
  type TerminalOutputConnection,
  hostTerminalStream,
  type TerminalOutputWriter,
  type TerminalOutputWriterOptions,
} from "../terminal-output.js"
import type { RuntimeWorkerState, WorkerExecutor } from "../worker.js"

export function ownedStreams(stdio: WorkerExecutor["stdio"]): Stream[] {
  const streams = [stdio?.[0], stdio?.[1], stdio?.[2]]
  const owned: Stream[] = []
  for (let index = 0; index < streams.length; index++) {
    const stream = streams[index]
    if (stream) arrayAppend(owned, stream)
  }
  return owned
}

export function hostOutputWriter(
  connection: TerminalOutputConnection | undefined,
  options: TerminalOutputWriterOptions,
): TerminalOutputWriter | undefined {
  return connection ? attachTerminalOutput(connection, options) : undefined
}

export function initialStdio(
  runtimeState: RuntimeWorkerState | null,
  ownedStdio: Partial<Record<0 | 1 | 2, Stream>> | undefined,
  checkIoActive: () => void,
  hostOutput: TerminalOutputWriter | undefined,
  transport?: WorkerProcessTransport,
  /** A secondary thread image: its process's descriptors are already in the kernel table. */
  threadImage = false,
): {
  stdio: Partial<Record<0 | 1 | 2, Stream | null>> | undefined
  discarded: Stream[]
} {
  if (
    threadImage ||
    transport?.exactDescriptors === true ||
    (runtimeState && runtimeState.parentPid !== 0)
  )
    return {
      stdio: { 0: null, 1: null, 2: null },
      discarded: ownedStreams(ownedStdio),
    }
  // The root's stdio are its page destinations. Stdin has no input, so a read is end of file, as
  // a child's inherited stdin is; naming it lets every lane of the process reach the same one.
  if (!ownedStdio && hostOutput)
    return {
      stdio: {
        0: hostTerminalStream(0, hostOutput, checkIoActive),
        1: hostTerminalStream(1, hostOutput, checkIoActive),
        2: hostTerminalStream(2, hostOutput, checkIoActive),
      },
      discarded: [],
    }
  if (!ownedStdio) return { stdio: undefined, discarded: [] }
  return {
    stdio: {
      ...(ownedStdio[0] ? { 0: guardedStream(ownedStdio[0], checkIoActive) } : {}),
      ...(ownedStdio[1] ? { 1: guardedStream(ownedStdio[1], checkIoActive) } : {}),
      ...(ownedStdio[2] ? { 2: guardedStream(ownedStdio[2], checkIoActive) } : {}),
    },
    discarded: [],
  }
}

/**
 * The preopens an image places. A secondary thread image places none: its process's preopens are
 * already in the kernel table, and placing another would bind a new descriptor per thread.
 */
export function initialPreopens(
  transport: WorkerProcessTransport | undefined,
  threadImage = false,
): Record<string, string> {
  return threadImage || transport?.exactDescriptors === true ? {} : { "/": "/" }
}

function tableOwnedStdio(
  descriptors: Wasi["descriptors"],
  discarded: readonly Stream[],
): Set<Stream> {
  const tableOwned = new SetConstructor<Stream>()
  for (let index = 0; index < discarded.length; index++) {
    const stream = discarded[index]!
    if (descriptors.hasResource(stream)) setAdd(tableOwned, stream)
  }
  return tableOwned
}

export function closeDiscardedStdio(
  discarded: readonly Stream[],
  tableOwned: ReadonlySet<Stream>,
): void {
  const closed = new SetConstructor<Stream>()
  const errors: unknown[] = []
  for (let index = 0; index < discarded.length; index++) {
    const stream = discarded[index]!
    if (setHas(tableOwned, stream) || setHas(closed, stream)) continue
    setAdd(closed, stream)
    try {
      stream.close?.()
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length) throw new AggregateError(errors, "stdio release failed")
}

/** Why a Worker tears down its POSIX descriptor state: the process exits, a thread member
 * leaves, or exec replaces the image and keeps the descriptors it inherits. */
export const PosixTeardownKind = objectFreeze({
  PROCESS_EXIT: "process-exit",
  THREAD_MEMBER: "thread-member",
  /**
   * An image of a threaded process: its sibling threads share the descriptors and locks until they
   * stop, and the kernel releases both when the process exits, so the image only forgets them.
   */
  THREADED_PROCESS: "threaded-process",
  EXEC: "exec",
} as const)

export type PosixTeardownMode =
  | { readonly kind: typeof PosixTeardownKind.PROCESS_EXIT }
  | { readonly kind: typeof PosixTeardownKind.THREAD_MEMBER }
  | { readonly kind: typeof PosixTeardownKind.THREADED_PROCESS }
  | { readonly kind: typeof PosixTeardownKind.EXEC; readonly keptFds: ReadonlySet<number> }

export function disposeProcessDescriptors(
  wasi: Wasi,
  discarded: readonly Stream[],
  posixMode: PosixTeardownMode = { kind: PosixTeardownKind.PROCESS_EXIT },
): void {
  const tableOwned = tableOwnedStdio(wasi.descriptors, discarded)
  const errors: unknown[] = []
  wasi.dropWatches()
  const threaded = posixMode.kind === PosixTeardownKind.THREADED_PROCESS
  try {
    if (posixMode.kind === PosixTeardownKind.EXEC)
      wasi.releaseUninheritedPosixLocks(posixMode.keptFds)
    else if (posixMode.kind === PosixTeardownKind.THREAD_MEMBER) wasi.suppressPosixClose()
    else if (!threaded) wasi.releasePosixLocks()
  } catch (error) {
    errors.push(error)
  }
  try {
    if (threaded) wasi.descriptors.forget()
    else wasi.descriptors.dispose()
  } catch (error) {
    errors.push(error)
  }
  try {
    closeDiscardedStdio(discarded, tableOwned)
  } catch (error) {
    errors.push(error)
  }
  if (errors.length) throw new AggregateError(errors, "descriptor release failed")
}
