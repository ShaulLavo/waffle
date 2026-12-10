import { isCollectedProcess } from "./directory.js";
import {
  EXEC_ACCESS_CELL,
  EXEC_ACCESS_COMPLETION_BYTES,
  ExecAccessState,
  isValidExecAccessInput,
} from "./exec.js";
import {
  Int32ArrayConstructor,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsStore,
  isSharedArrayBuffer,
  sharedArrayBufferByteLength,
} from "./intrinsics.ts";
import { readOutcome } from "./outcome.js";
import { executableAccessResult } from "./supervisor/access.js";
import type { ExecutableRegistry } from "./registry.js";
import { CommandPrograms, ProcessErrno, ProcessError } from "./types.js";
import {
  wakeWorkerProcess,
  workerProcessDirectoryId,
  workerProcessState,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "./worker-client.js";
import { ProcOperation } from "./owner/proc-operation.js";

/** Maximum total in-flight VFS `exec-access` queries per process (including settling cancellations). */
export const MAX_ACTIVE_EXEC_ACCESS = 8;

export type ExecAccessMessage = Extract<
  WorkerProcessMessage,
  { operation: typeof ProcOperation.EXEC_ACCESS }
>;

interface ActiveExecAccessQuery {
  readonly cells: Int32Array;
  readonly directory: string;
  readonly generation: number;
  readonly sender: WorkerProcessTransport;
  readonly abort: AbortController;
  settled: boolean;
}

export interface ExecAccessBrokerOptions {
  active(sender: WorkerProcessTransport): boolean;
  check(
    sender: WorkerProcessTransport,
    path: string,
    cwd: string,
    active: () => void,
    signal: AbortSignal,
    trackPendingVfs: (pending: Promise<unknown>) => void,
  ): Promise<number>;
}

function validateCompletionCells(completion: unknown): Int32Array | undefined {
  if (
    !isSharedArrayBuffer(completion) ||
    sharedArrayBufferByteLength(completion) !== EXEC_ACCESS_COMPLETION_BYTES
  ) {
    return undefined;
  }
  return new Int32ArrayConstructor(completion);
}

function wakeSenderBestEffort(sender: WorkerProcessTransport): void {
  try {
    wakeWorkerProcess(sender);
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
  }
}

function publishResult(cells: Int32Array, result: number, sender: WorkerProcessTransport): void {
  if (atomicsLoad(cells, EXEC_ACCESS_CELL.STATE) !== ExecAccessState.PENDING) return;
  atomicsStore(cells, EXEC_ACCESS_CELL.RESULT, result);
  if (
    atomicsCompareExchange(
      cells,
      EXEC_ACCESS_CELL.STATE,
      ExecAccessState.PENDING,
      ExecAccessState.DONE,
    ) === ExecAccessState.PENDING
  ) {
    wakeSenderBestEffort(sender);
  }
}

function publishQuery(query: ActiveExecAccessQuery, result: number): void {
  if (query.settled) return;
  query.settled = true;
  publishResult(query.cells, result, query.sender);
}

/** Authenticated broker helper for synchronous Worker `runtime_proc.exec_access` queries. */
export class ExecAccessBroker {
  private readonly inFlight = new Map<number, Set<ActiveExecAccessQuery>>();
  private disposed = false;

  constructor(private readonly options: ExecAccessBrokerOptions) {}

  revoke(pid: number, directory?: string, generation?: number): void {
    const queries = this.inFlight.get(pid);
    if (!queries) return;
    for (const query of queries) {
      if (directory !== undefined && query.directory !== directory) continue;
      if (generation !== undefined && query.generation !== generation) continue;
      query.abort.abort(
        new ProcessError(ProcessErrno.SRCH, "querying process has exited or cancelled"),
      );
      publishQuery(query, -ProcessErrno.SRCH);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const pid of this.inFlight.keys()) this.revoke(pid);
  }

  async handle(message: ExecAccessMessage, sender: WorkerProcessTransport): Promise<void> {
    const cells = validateCompletionCells(message.completion);
    if (!cells) return;
    if (atomicsLoad(cells, EXEC_ACCESS_CELL.STATE) !== ExecAccessState.PENDING) return;

    let state: ReturnType<typeof workerProcessState>;
    try {
      state = workerProcessState(sender);
    } catch (error) {
      if (!isCollectedProcess(error)) throw error;
      publishResult(cells, -ProcessErrno.SRCH, sender);
      return;
    }

    if (this.disposed || !this.options.active(sender) || readOutcome(state.signals.outcome)) {
      publishResult(cells, -ProcessErrno.SRCH, sender);
      return;
    }
    if (!isValidExecAccessInput(message.path, message.cwd)) {
      publishResult(cells, -ProcessErrno.INVAL, sender);
      return;
    }

    let queries = this.inFlight.get(state.pid);
    if ((queries?.size ?? 0) >= MAX_ACTIVE_EXEC_ACCESS) {
      publishResult(cells, -ProcessErrno.AGAIN, sender);
      return;
    }
    if (!queries) {
      queries = new Set();
      this.inFlight.set(state.pid, queries);
    }

    const query: ActiveExecAccessQuery = {
      cells,
      directory: workerProcessDirectoryId(sender),
      generation: sender.generation,
      sender,
      abort: new AbortController(),
      settled: false,
    };
    queries.add(query);
    await this.runQuery(state, query, message.path, message.cwd, queries);
  }

  private isQueryLive(
    state: ReturnType<typeof workerProcessState>,
    query: ActiveExecAccessQuery,
  ): boolean {
    if (this.disposed || query.abort.signal.aborted) return false;
    if (atomicsLoad(query.cells, EXEC_ACCESS_CELL.STATE) !== ExecAccessState.PENDING) return false;
    if (readOutcome(state.signals.outcome)) return false;
    return this.options.active(query.sender);
  }

  private async runQuery(
    state: ReturnType<typeof workerProcessState>,
    query: ActiveExecAccessQuery,
    path: string,
    cwd: string,
    queries: Set<ActiveExecAccessQuery>,
  ): Promise<void> {
    const active = (): void => {
      if (!this.isQueryLive(state, query)) {
        throw new ProcessError(ProcessErrno.SRCH, "querying process has exited or cancelled");
      }
    };
    let settlingVfs = 0;
    let queryFinished = false;
    const releaseIfSettled = (): void => {
      if (!queryFinished || settlingVfs > 0) return;
      queries.delete(query);
      if (queries.size === 0) this.inFlight.delete(state.pid);
    };
    const trackPendingVfs = (pending: Promise<unknown>): void => {
      settlingVfs++;
      const done = (): void => {
        settlingVfs--;
        releaseIfSettled();
      };
      void pending.then(done, done);
    };
    let result = 0;
    try {
      active();
      result = await this.options.check(
        query.sender,
        path,
        cwd,
        active,
        query.abort.signal,
        trackPendingVfs,
      );
      active();
    } catch (error) {
      result = executableAccessResult(error);
    } finally {
      queryFinished = true;
      releaseIfSettled();
    }
    if (query.settled) return;
    const outcome = this.isQueryLive(state, query) ? result : -ProcessErrno.SRCH;
    publishQuery(query, outcome);
  }
}

export function rejectExecAccess(message: ExecAccessMessage, errno = ProcessErrno.SRCH): void {
  const cells = validateCompletionCells(message.completion);
  if (!cells) return;
  if (atomicsLoad(cells, EXEC_ACCESS_CELL.STATE) !== ExecAccessState.PENDING) return;
  publishResult(cells, -errno, message.transport);
}

/** Shared `ExecAccessBroker` wiring for `BrowserProcessBroker` roots and child images. */
export function createRegistryExecAccessBroker(options: {
  readonly registry: ExecutableRegistry;
  active(sender: WorkerProcessTransport): boolean;
  commandPrograms(sender: WorkerProcessTransport): CommandPrograms | undefined;
  filesystemContextKey(sender: WorkerProcessTransport): number;
}): ExecAccessBroker {
  return new ExecAccessBroker({
    active: options.active,
    check: async (sender, path, cwd, active, signal, trackPendingVfs) => {
      const cwdArg = cwd === "" ? null : cwd;
      const cwdContext = cwd === "" ? { context: options.filesystemContextKey(sender) } : undefined;
      await options.registry.check(
        path,
        cwdArg,
        active,
        options.commandPrograms(sender),
        cwdContext,
        signal,
        trackPendingVfs,
      );
      return 0;
    },
  });
}
