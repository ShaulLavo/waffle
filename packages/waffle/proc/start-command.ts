import type { RuntimeTerminal } from "../core/terminal-handle.js";
import { snapshotCommand } from "./command-options.js";
import type { Runtime } from "../runtime.js";
import type { CommandPrograms } from "./registry.js";
import type { ProcessExit, ProcessSignal } from "./types.js";

/** @public What happens to the rest of the tree when the command's first process ends. */
export type CommandLeaderExit = "join" | "stop";

export interface CommandOutputOptions {
  readonly limitBytes?: number;
  readonly onChunk?: (bytes: Uint8Array) => undefined;
}

export interface CommandOptions {
  readonly filesystem: "runtime-root";
  /**
   * Which guest programs the command and its descendants may start or replace their image
   * with. `"byte-backed"`, the default, admits interrupt-rewritten byte-backed guest Wasm
   * programs (both registered source programs and executable raw VFS `\0asm` files on the
   * built-in Preview 1 guest launcher). `"guest"` also admits compiled modules registered
   * with `cooperative: true`. Waffle cannot interrupt those: a stop takes effect when the
   * module next polls, or when the browser ends its Worker. Host commands, host adapters,
   * scripts, and non-Wasm files are refused either way.
   */
  readonly programs?: CommandPrograms;
  /**
   * `"join"`, the default, lets descendants that outlive the first process finish. `"stop"`
   * stops them as `kill()` would once the first process has its outcome, which the result keeps.
   */
  readonly onLeaderExit?: CommandLeaderExit;
  /**
   * Present the standard descriptors Waffle provides as a terminal. Pass a `RuntimeTerminal`
   * from `runtime.openTerminal()` to attach a real interactive PTY (child starts as a new
   * session leader with that terminal as its controlling terminal and foreground process group).
   * Pass `true` to mark captured stdio as `isatty` without interactive input. By default stdio
   * uses pipes (`isatty` is false).
   */
  readonly terminal?: boolean | RuntimeTerminal;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly stdin?: Uint8Array | ReadableStream<Uint8Array> | "closed";
  readonly stdout?: CommandOutputOptions | "closed";
  readonly stderr?: CommandOutputOptions | "closed";
  readonly deadlineMs?: number;
}

export type SpawnCommandOptions = Omit<CommandOptions, "args" | "filesystem">;

export interface CommandOutput {
  readonly bytes: Uint8Array;
  readonly truncated: boolean;
}

type StopRequest = "kill" | "deadline";

export type CommandResult = Readonly<{
  stdout: CommandOutput;
  stderr: CommandOutput;
}> &
  (
    | Readonly<{ exit: ProcessExit; stopRequested?: StopRequest }>
    | Readonly<{ exit: null; stopRequested: StopRequest }>
  );

export interface RunningCommand {
  readonly result: Promise<CommandResult>;
  signal(signal: ProcessSignal): Promise<void>;
  kill(): Promise<CommandResult>;
}

/** Run an installed, byte-backed Wasm program in the caller's runtime. */
export function startCommand(
  runtime: Runtime,
  executable: string,
  options: CommandOptions,
): RunningCommand {
  const started = performance.now();
  return startPreparedCommand(runtime, executable, snapshotCommand(executable, options), started);
}

export function startPreparedCommand(
  runtime: Runtime,
  executable: string,
  input: CommandOptions,
  started: number,
  killedAt?: number,
): RunningCommand {
  const stopped = new AbortController();
  let stopRequested: StopRequest | undefined;
  let settled = false;
  const stop = (reason: StopRequest) => {
    if (settled || stopRequested) return;
    stopRequested = reason;
    stopped.abort();
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (
    killedAt !== undefined &&
    (input.deadlineMs === undefined || killedAt - started < input.deadlineMs)
  )
    stop("kill");
  if (!stopRequested && input.deadlineMs !== undefined) {
    const remaining = input.deadlineMs - (performance.now() - started);
    if (remaining <= 0) stop("deadline");
    else timer = setTimeout(() => stop("deadline"), Math.ceil(remaining));
  }
  const running = import("../browser/run-command.js").then(({ runCommand }) =>
    runCommand(runtime, executable, input, stopped.signal),
  );
  let active: typeof running | undefined = running;
  const result: Promise<CommandResult> = running
    .then((command) => command.result)
    .then(({ exit, stdout, stderr }) => {
      if (exit) return { exit, stdout, stderr, ...(stopRequested ? { stopRequested } : {}) };
      if (!stopRequested) throw new Error("Command did not reserve its leader");
      return { exit: null, stdout, stderr, stopRequested };
    })
    .finally(() => {
      settled = true;
      active = undefined;
      clearTimeout(timer);
    });
  return {
    result,
    async signal(signal) {
      if (signal === 9) {
        stop("kill");
        return;
      }
      await (await active)?.signal(signal);
    },
    kill() {
      stop("kill");
      return result;
    },
  };
}
