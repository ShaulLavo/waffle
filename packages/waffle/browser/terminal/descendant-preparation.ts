import { wakeDirectory } from "../../proc/directory.js";
import {
  atomicsWaitAsync,
  isInstance,
  observeRejectedPromise,
  PromiseConstructor,
} from "../../proc/intrinsics.js";
import type { ProcessObservationTransfer } from "../../proc/observation.js";
import { readOutcome } from "../../proc/outcome.js";
import {
  ProcessError,
  ProcessErrno,
  type CommandProcessContext,
  type ProcessContext,
  type ProcessHandle,
} from "../../proc/types.js";
import {
  workerProcessDirectoryId,
  workerProcessState,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js";
import {
  prepareTerminalDescendant,
  terminalPreparationReceipt,
  type TerminalAuthority,
  type TerminalControlTurn,
  type TerminalControlReceipt,
  type TerminalResult,
  type TerminalFailure,
} from "../terminal-session.js";

/** A reserved, admitted descendant of a runtime root whose adapter has not launched. */
export interface RuntimeDescendant {
  readonly pid: number;
  readonly parentPid: number;
  readonly job: number;
  /** A frozen structured clone of the spawn's metadata without the runtime-owned `filesystem`
   * and `pipeRegistry` fields. Inherited fields are the parent's claims, not membership. */
  readonly data: Readonly<Record<string, unknown>>;
}
export type RootPreparationCompletion =
  | { readonly kind: "rolled-back"; readonly receipt: TerminalControlReceipt }
  | {
      readonly kind: "committed";
      readonly entry: "not-entered" | "adapter-invoked";
      readonly receipt: TerminalControlReceipt;
    };
export interface RootDescendantPreparation {
  readonly terminal: TerminalAuthority;
  /** Synchronous, once under a granted root turn; publish local maps with turn.publish. */
  run(descendant: RuntimeDescendant, turn: TerminalControlTurn): TerminalResult<void>;
  /** Once before onChildExit/retirement can run. Committed means exit cleanup owns membership. */
  settled?(descendant: RuntimeDescendant, completion: RootPreparationCompletion): undefined;
}
interface DescendantHook {
  readonly prepare: RootDescendantPreparation;
  readonly directory: string;
}
interface PendingPreparation {
  readonly pid: number;
  readonly rootPid: number;
  readonly observation: ProcessObservationTransfer;
  readonly controller: AbortController;
  readonly settled: Promise<void>;
  phase: "preparing" | "handed-off" | "settling" | "settled";
  receipt: TerminalControlReceipt;
  entry: "not-entered" | "adapter-invoked";
  finish(): void;
}
const reservedDescendantData = ["filesystem", "pipeRegistry"];

export function captureDescendantPreparation(
  prepare: RootDescendantPreparation,
  transport: WorkerProcessTransport,
): DescendantHook {
  return {
    prepare: Object.freeze({
      terminal: prepare.terminal,
      run: prepare.run,
      settled: prepare.settled,
    }),
    directory: workerProcessDirectoryId(transport),
  };
}

interface PreparationHost {
  root(pid: number): WorkerProcessTransport | undefined;
  generation(pid: number): number | undefined;
  suspended(): boolean;
  retainRoot(pid: number): () => void;
  launch(context: ProcessContext | CommandProcessContext): ProcessHandle | Promise<ProcessHandle>;
  onSettled(): void;
  report(error: unknown): void;
}

/** Owns queued terminal turns and the root leases they hold until adapter entry or rollback. */
export class RootDescendantPreparations {
  readonly #hooks = new Map<number, DescendantHook>();
  readonly #pending = new Set<PendingPreparation>();

  constructor(private readonly host: PreparationHost) {}

  registerRoot(pid: number, hook: DescendantHook): void {
    this.#hooks.set(pid, hook);
  }

  removeRoot(pid: number): void {
    this.#hooks.delete(pid);
  }

  clearRoots(): void {
    this.#hooks.clear();
  }

  /** Required preparation is captured before any asynchronous acquisition. */
  launch(
    context: ProcessContext | CommandProcessContext,
    transport: WorkerProcessTransport | undefined,
  ): ProcessHandle | Promise<ProcessHandle> {
    if (!transport) return this.host.launch(context);
    const { rootPid } = workerProcessState(transport);
    const hook = rootPid === context.pid ? undefined : this.#hooks.get(rootPid);
    if (!hook || hook.directory !== workerProcessDirectoryId(transport))
      return this.host.launch(context);
    return this.prepareDescendant(context, hook, transport);
  }

  settlement(pid: number): Promise<void> | undefined {
    return Array.from(this.#pending).find((record) => record.pid === pid)?.settled;
  }

  settlements(): Promise<void>[] {
    return Array.from(this.#pending.values(), (record) => record.settled);
  }

  blocksAdmission(matches: (observation: ProcessObservationTransfer) => boolean): boolean {
    for (const record of this.#pending) if (matches(record.observation)) return true;
    return false;
  }

  blocksReplacement(pid: number, directory: string): boolean {
    for (const record of this.#pending) {
      if (record.pid === pid) continue;
      const root = this.host.root(record.rootPid);
      if (root && workerProcessDirectoryId(root) === directory) return true;
    }
    return false;
  }

  private preparationFailure(
    context: ProcessContext | CommandProcessContext,
    hook: DescendantHook,
    rootPid: number,
  ): TerminalFailure | undefined {
    if (this.host.suspended() || this.#hooks.get(rootPid) !== hook) return "CANCELED";
    if (this.host.generation(context.pid) !== context.generation || readOutcome(context.outcome))
      return "CANCELED";
    const root = this.host.root(rootPid);
    if (!root || readOutcome(workerProcessState(root).signals.outcome)) return "PROCESS_GONE";
    return undefined;
  }
  private beginPreparation(
    context: ProcessContext | CommandProcessContext,
    rootPid: number,
    initial: TerminalControlReceipt,
    hook: DescendantHook,
    descendant: RuntimeDescendant,
  ): PendingPreparation {
    const controller = new AbortController();
    const release = this.host.retainRoot(rootPid);
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const record: PendingPreparation = {
      pid: context.pid,
      rootPid,
      observation: context.observation,
      controller,
      settled,
      phase: "preparing",
      receipt: initial,
      entry: "not-entered",
      finish: () => {
        if (record.phase === "settled" || record.phase === "settling") return;
        record.phase = "settling";
        const completion: RootPreparationCompletion =
          record.receipt.phase === "committed"
            ? { kind: "committed", entry: record.entry, receipt: record.receipt }
            : { kind: "rolled-back", receipt: record.receipt };
        try {
          notifyPreparationSettlement(hook, descendant, completion);
        } catch (error) {
          this.host.report(error);
        } finally {
          this.#pending.delete(record);
          record.phase = "settled";
          settle();
          release();
          this.host.onSettled();
        }
      },
    };
    this.#pending.add(record);
    context.registerRevocation(() => {
      if (record.phase === "preparing") controller.abort();
    });
    return record;
  }
  private async watchPreparation(
    context: ProcessContext | CommandProcessContext,
    hook: DescendantHook,
    transport: WorkerProcessTransport,
    record: PendingPreparation,
  ): Promise<void> {
    const wake = new Int32Array(transport.directory, 4, 1);
    while (this.#pending.has(record) && record.phase === "preparing") {
      const seen = Atomics.load(wake, 0);
      if (this.preparationFailure(context, hook, record.rootPid)) {
        record.controller.abort();
        return;
      }
      const waiting = atomicsWaitAsync(wake, 0, seen);
      if (waiting.async) await waiting.value;
    }
  }
  private async prepareDescendant(
    context: ProcessContext | CommandProcessContext,
    hook: DescendantHook,
    transport: WorkerProcessTransport,
  ): Promise<ProcessHandle> {
    const state = workerProcessState(transport);
    const root = this.host.root(state.rootPid);
    if (!root) throw new ProcessError(ProcessErrno.CANCELED, "preparation root is gone");
    const claims = { ...(transport.data as Record<string, unknown>) };
    for (const key of reservedDescendantData) delete claims[key];
    const descendant = Object.freeze({
      pid: state.pid,
      parentPid: state.parentPid,
      job: state.job,
      data: Object.freeze(structuredClone(claims)),
    });
    const initial = terminalPreparationReceipt(hook.prepare.terminal, root);
    const record = this.beginPreparation(context, state.rootPid, initial, hook, descendant);
    void this.watchPreparation(context, hook, transport, record).catch((error) => {
      record.controller.abort();
      this.host.report(error);
    });
    try {
      const result = await prepareTerminalDescendant({
        terminal: hook.prepare.terminal,
        root,
        signal: record.controller.signal,
        check: () => this.preparationFailure(context, hook, state.rootPid),
        settled: (receipt) => {
          record.receipt = receipt;
        },
        work: (turn) => hook.prepare.run(descendant, turn),
        finish: (result, receipt) =>
          this.handoffPreparation(context, hook, transport, record, result, receipt),
      });
      if (result.kind === "error") throw terminalPreparationError(result.code);
      return result.value;
    } finally {
      record.finish();
      wakeDirectory(transport.directory);
    }
  }
  private handoffPreparation(
    context: ProcessContext | CommandProcessContext,
    hook: DescendantHook,
    transport: WorkerProcessTransport,
    record: PendingPreparation,
    result: TerminalResult<void>,
    receipt: TerminalControlReceipt,
  ): ProcessHandle | Promise<ProcessHandle> {
    record.receipt = receipt;
    try {
      if (result.kind === "error") throw terminalPreparationError(result.code);
      const failure = this.preparationFailure(context, hook, record.rootPid);
      if (failure) throw terminalPreparationError(failure);
      record.phase = "handed-off";
      record.entry = "adapter-invoked";
      wakeDirectory(transport.directory);
      return this.host.launch(context);
    } finally {
      record.finish();
      wakeDirectory(transport.directory);
    }
  }
  cancel(pid?: number): void {
    for (const record of this.#pending)
      if (
        record.phase === "preparing" &&
        (pid === undefined || record.pid === pid || record.rootPid === pid)
      )
        record.controller.abort();
  }
}

function notifyPreparationSettlement(
  hook: DescendantHook,
  descendant: RuntimeDescendant,
  completion: RootPreparationCompletion,
): void {
  const notification: unknown = hook.prepare.settled?.(descendant, completion);
  if (notification === undefined) return;
  if (isInstance(notification, PromiseConstructor)) observeRejectedPromise(notification);
  throw new TypeError("preparation settlement must return undefined synchronously");
}

function terminalPreparationErrno(code: TerminalFailure): number {
  if (code === "CAPACITY") return ProcessErrno.AGAIN;
  if (code === "CANCELED" || code === "PROCESS_GONE") return ProcessErrno.CANCELED;
  if (code === "CLOSED" || code === "EXHAUSTED") return 29;
  return ProcessErrno.INVAL;
}

function terminalPreparationError(code: TerminalFailure): ProcessError {
  return new ProcessError(terminalPreparationErrno(code), `terminal preparation failed: ${code}`);
}
