import { atomicsWaitAsync, atomicsWaitAsyncBigInt } from "./intrinsics/host.js";
import type { VfsConnection as FilesystemConnection } from "../vfs/runtime-bridge.js";
import {
  CommandStdioError,
  type HostCommandContext,
  type ProcessQuery,
  type DelegatedSignals,
} from "./command.js";
import { CommandStdio } from "./command-stdio.js";
import { TaggedCells, controlLoad, controlNotify } from "./control.js";
import { isCollectedProcess } from "./directory.js";
import { readOutcome } from "./outcome.js";
import { defaultSignalTerminates } from "./signals.js";
import {
  ProcessExitKind,
  snapshotLogicalProcessIdentity,
  type CommandProcessContext,
  type ProcessHandle,
} from "./types.js";

export interface CommandCapabilities {
  readonly processes: ProcessQuery;
  readonly signals: DelegatedSignals | null;
  readonly connectFilesystem?: () => FilesystemConnection;
  readonly onOwnerLost?: (listener: () => void) => () => void;
}

export function runCommand(
  context: CommandProcessContext,
  capabilities: CommandCapabilities,
): ProcessHandle {
  const abort = new AbortController();
  const revoke = () => {
    if (abort.signal.aborted) return;
    abort.abort();
    controlNotify(context.interrupt, 0);
  };
  const unregister = context.registerRevocation(revoke);
  const admission = context.command.definition.admission;
  const leave = context.command.definition.retain?.();
  const isCanceled = (): boolean => {
    if (abort.signal.aborted) return true;
    try {
      if (readOutcome(context.outcome) !== null) return true;
      const signal = controlLoad(context.interrupt, 0);
      return signal !== 0 && defaultSignalTerminates(signal);
    } catch (error) {
      if (isCollectedProcess(error)) return true;
      throw error;
    }
  };
  let stdio: CommandStdio;
  try {
    stdio = new CommandStdio(
      context.descriptors,
      abort.signal,
      abort.signal.aborted ? undefined : capabilities.connectFilesystem?.(),
      isCanceled,
    );
  } catch (error) {
    unregister();
    leave?.();
    throw error;
  }
  const unsubOwnerLost = capabilities.onOwnerLost?.(() => stdio.notifyOwnerLost());
  let stopping: Promise<void> | undefined;
  const task = execute(context, capabilities, stdio, abort.signal);
  const watching = watchSignals(context, abort.signal);
  void watching.catch((error) => {
    if (!abort.signal.aborted) context.fail(error);
  });
  void task.catch(() => {});
  return {
    terminate() {
      stopping ??= finish();
      return stopping;
    },
  };

  async function finish(): Promise<void> {
    revoke();
    await task;
    await watching;
    await stdio.settle();
    unsubOwnerLost?.();
    unregister();
    leave?.();
  }

  async function execute(
    process: CommandProcessContext,
    borrowed: CommandCapabilities,
    io: CommandStdio,
    signal: AbortSignal,
  ): Promise<void> {
    await Promise.resolve();
    if (signal.aborted || admission?.aborted) {
      if (!signal.aborted) process.startFailed(new Error("Program was uninstalled"));
      return;
    }
    if (!process.started()) return;
    const request = Object.freeze({
      executable: process.request.executable,
      argv: Object.freeze(process.request.argv.slice()),
      env: Object.freeze({ ...process.request.env }),
      cwd: process.request.cwd,
    });
    const command: HostCommandContext = Object.freeze({
      pid: process.pid,
      parentPid: process.parentPid,
      processIdentity: snapshotLogicalProcessIdentity(process.processIdentity),
      request,
      stdin: io.stdin,
      stdout: io.stdout,
      stderr: io.stderr,
      processes: borrowed.processes,
      signals: borrowed.signals,
      abort: signal,
    });
    try {
      const code = await process.command.run(command);
      if (isCanceled()) return;
      if (!Number.isInteger(code) || code < 0 || code > 255)
        throw new TypeError("Command exit code must be an integer from 0 to 255");
      process.exit(code);
    } catch (error) {
      if (isCanceled()) return;
      if (error instanceof CommandStdioError && error.code === "EPIPE") process.defaultSignal(13);
      else process.fail(error);
    }
  }
}

async function watchSignals(context: CommandProcessContext, abort: AbortSignal): Promise<void> {
  const word =
    context.interrupt instanceof TaggedCells ? context.interrupt.cells : context.interrupt;
  while (!abort.aborted) {
    const waiting =
      word instanceof BigInt64Array
        ? atomicsWaitAsyncBigInt(word, 0, Atomics.load(word, 0))
        : atomicsWaitAsync(word, 0, Atomics.load(word, 0));
    const outcome = readOutcome(context.outcome);
    const signal = controlLoad(context.interrupt, 0);
    if (outcome?.kind === ProcessExitKind.SIGNALED || signal)
      context.defaultSignal(outcome?.kind === ProcessExitKind.SIGNALED ? outcome.code : signal);
    if (abort.aborted) return;
    await waiting.value;
  }
}
