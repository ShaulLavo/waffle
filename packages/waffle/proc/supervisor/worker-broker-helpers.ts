import { controlLoad, type ControlCells } from "../control.js";
import {
  collectDirectoryJob,
  findDirectoryJob,
  isCollectedProcess,
  type DirectoryHandle,
} from "../directory.js";
import { readOutcome } from "../outcome.js";
import type { ProcessAdmissionEvent } from "../admission.js";
import type { SignalTransport } from "../signals.js";
import type { SpawnFinalizer } from "./spawn-finalizer.js";
import type { ProcessSupervisor } from "../supervisor.js";
import { ProcessExitKind, ProcessErrno, ProcessError, type ProcessExit } from "../types.js";
import { ExecAccessBroker } from "../exec-access.js";
import {
  confirmWorkerProcessJob,
  workerProcessDirectoryId,
  type WorkerProcessTransport,
} from "../worker-client.js";
import { JobLifetimeState } from "../table.js";

export interface SpawnRefusal {
  readonly error: unknown;
  /** The refused child's cleanup, started inside the turn that published the refusal. */
  readonly cleanup: Promise<void>;
}

export type BrokerProcessBinding =
  | {
      readonly kind: "worker";
      readonly transport: WorkerProcessTransport;
      readonly finalizer?: SpawnFinalizer;
    }
  | {
      readonly kind: "preset";
      readonly handle: DirectoryHandle;
    };

export interface RejectedCleanup {
  resourcesReleased: boolean;
  fenced: boolean;
  discardPending: boolean;
  rollbackFailure?: { readonly error: unknown };
  readonly finalizer: SpawnFinalizer;
  readonly transport: WorkerProcessTransport;
  readonly job: number;
}

export function bindingHandle(binding: BrokerProcessBinding): DirectoryHandle {
  return binding.kind === "worker" ? binding.transport : binding.handle;
}

export function closedError(reason: ProcessAdmissionEvent["reason"]): ProcessError {
  if (reason === "unknown-parent")
    return new ProcessError(ProcessErrno.SRCH, "unknown process directory");
  return new ProcessError(ProcessErrno.SRCH, "process admission is closed");
}

export function preselectedReason(outcome: ProcessExit | null): ProcessAdmissionEvent["reason"] {
  if (!outcome) return undefined;
  if (outcome.kind === ProcessExitKind.EXITED) return "preselected-exit";
  if (outcome.kind === ProcessExitKind.SIGNALED) return "preselected-signal";
  return "preselected-start-failed";
}

export function observeSharedOutcome(
  supervisor: ProcessSupervisor,
  pid: number,
  signals: SignalTransport,
): void {
  const outcome = readOutcome(signals.outcome);
  if (outcome?.kind === ProcessExitKind.SIGNALED) {
    supervisor.defaultSignal(pid, outcome.code);
    return;
  }
  if (outcome?.kind === ProcessExitKind.START_FAILED) {
    supervisor.failStart(pid, { code: outcome.error });
    return;
  }
  if (outcome) {
    supervisor.exit(pid, outcome.code);
    return;
  }
  const signal = controlLoad(signals.requestedSignal, 0);
  if (signal) supervisor.observeSignal(pid, signal);
}

/** Run every teardown step whatever the others throw, and return what they threw, in order. */
export function attemptEach(steps: readonly (() => unknown)[]): unknown[] {
  const failures: unknown[] = [];
  for (const step of steps)
    try {
      step();
    } catch (error) {
      failures.push(error);
    }
  return failures;
}

/** Throw a single failure as it is, and several as one AggregateError. */
export function throwFailures(failures: readonly unknown[], message: string): void {
  if (failures.length > 1) throw new AggregateError(failures, message);
  if (failures.length) throw failures[0];
}

export function combineCleanupErrors(errors: readonly unknown[], message: string): unknown {
  if (errors.length === 0) return undefined;
  return errors.length === 1 ? errors[0] : new AggregateError(errors, message);
}

/** A listed directory job can be collected by another worker before its words are read.
 * A collected job is gone, so callers skip it. Every other failure still escapes. */
export function loadUnlessCollected(cells: ControlCells): number | undefined {
  try {
    return controlLoad(cells);
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
    return undefined;
  }
}

/** A collector publishes its claim (pending -1) before it frees the header, so a claimed job
 * still looks valid until then. Either state means another worker consumed it. */
export function sharedJobConsumed(
  group: NonNullable<ReturnType<typeof findDirectoryJob>>,
): boolean {
  const pending = loadUnlessCollected(group.pending);
  return pending === undefined || pending < 0;
}

/** CHILD here means another worker's wait won the collection, which finishes this job too. */
export function collectUnlessCollected(
  directory: SharedArrayBuffer,
  group: NonNullable<ReturnType<typeof findDirectoryJob>>,
): void {
  try {
    collectDirectoryJob(directory, group.slot, group.id);
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
  }
}

export function sharedLifetimeState(value: number): JobLifetimeState {
  if (value === 0) return JobLifetimeState.INDEPENDENT;
  if (value === 1) return JobLifetimeState.ATTACHED;
  if (value === 2) return JobLifetimeState.DISARMED;
  if (value === 3) return JobLifetimeState.CLOSING;
  throw new ProcessError(ProcessErrno.INVAL, "invalid shared job lifetime state");
}

function confirmDisposedDirectory(
  identity: WorkerProcessTransport,
  onError: ((error: unknown) => void) | undefined,
): void {
  try {
    confirmWorkerProcessJob(identity);
  } catch (error) {
    if (isCollectedProcess(error)) return;
    try {
      onError?.(error);
    } catch {
      /* Diagnostics do not own the fence. */
    }
  }
}

/** No closure here retains the broker, descriptor tokens, or adapter payloads through a fence. */
export function confirmDisposedProcess(
  waiting: Promise<unknown>,
  identity: WorkerProcessTransport,
  gate: { complete: boolean },
  onError: ((error: unknown) => void) | undefined,
  noWorkerFinalizer?: SpawnFinalizer,
  completeRetirement?: () => void,
  liveFinalizer?: SpawnFinalizer,
): void {
  void waiting.then(() => {
    if (!gate.complete) {
      noWorkerFinalizer?.fail(new Error("Disposed process cleanup failed"));
      return;
    }
    if (noWorkerFinalizer) {
      noWorkerFinalizer.finishDisposal(
        () => confirmDisposedDirectory(identity, onError),
        completeRetirement,
      );
      return;
    }
    confirmDisposedDirectory(identity, onError);
    liveFinalizer?.untrackLive();
  });
}

/** Rejected spawns have no supervisor record; their own cleanup state owns confirmation. */
export function confirmRejectedDirectory(transport: WorkerProcessTransport): void {
  try {
    confirmWorkerProcessJob(transport);
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
  }
}

export function createBrokerAccesses(
  active: (sender: WorkerProcessTransport) => boolean,
  ready: () => Promise<ProcessSupervisor>,
  filesystemContextKey: (sender: WorkerProcessTransport) => number | undefined,
): ExecAccessBroker {
  const accesses = new ExecAccessBroker({
    active,
    check: async (sender, path, cwd, ensureActive, signal, trackPendingVfs) => {
      const supervisor = await ready();
      ensureActive();
      const stop = supervisor.registerRevocation(sender.pid, () =>
        accesses.revoke(sender.pid, workerProcessDirectoryId(sender), sender.generation),
      );
      try {
        return await supervisor.execAccess(sender.pid, path, cwd, {
          signal,
          trackPendingVfs,
          filesystemContextKey: filesystemContextKey(sender),
        });
      } finally {
        stop();
      }
    },
  });
  return accesses;
}
