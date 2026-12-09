import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";

export class CommandCleanupError extends Error {}

/** SIGTERM grace before SIGKILL, then the window for every owned process to disappear. */
const TERM_GRACE_MS = 2000;
const RETIRE_MS = 5000;
/** Captured output reaches EOF once its writers are gone; anything longer means one survived. */
const DRAIN_MS = 1000;
/** What a deadline reserves after it fires: TERM grace, retirement, drain and scheduling slack. */
export const OWNED_CLEANUP_MS = TERM_GRACE_MS + RETIRE_MS + DRAIN_MS + 1000;

/**
 * Ownership boundary. The outermost owned command gets a process group of its own. Process groups
 * do not nest, so a nested owner (one that runs under another's token) keeps its commands inside
 * that group, the one the outermost owner's teardown confirms on every platform. On Linux an
 * owner also owns every process that carries its token, which owners pass down through the
 * environment, so a `setsid` descendant is still retired.
 *
 * Out of scope: a descendant that both leaves the group and drops its environment
 * (`setsid env -i …`), and off Linux any descendant that leaves the group. Teardown cannot see
 * those, so build and test launches must not start them; `owned-subprocess.test.ts` audits that
 * compilers, linkers, the formatter, python3 and nested Bun stay inside.
 *
 * A nested owner reaches only its own leader and the processes carrying its token, never the
 * whole group, so it leaves scratch to the outermost owner: see `confirmsRetirement`.
 */
const OWNER_VARIABLE = "WAFFLE_OWNED_COMMAND";

/**
 * Whether this process's owned commands settle only after everything they started is gone, so
 * their scratch may be deleted. Only the outermost owner retires the process group they share;
 * a nested owner, on every platform, leaves scratch for it to remove after that retirement.
 */
export function confirmsRetirement(): boolean {
  return !process.env[OWNER_VARIABLE];
}
let owned = 0;

/** Signal a process (`pid`) or its group (`-pid`); false once it no longer exists. */
function signalOwned(target: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(target, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function ownerTokens(pid: string, variable: string): string[] {
  let environ: string;
  try {
    environ = readFileSync(`/proc/${pid}/environ`, "latin1");
  } catch {
    // Exited, a zombie's empty environment, or another user's process: none carry our tokens.
    return [];
  }
  const prefix = `${variable}=`;
  const entry = environ.split("\0").find((each) => each.startsWith(prefix));
  return entry ? entry.slice(prefix.length).split(":") : [];
}

/** Linux only: elsewhere an owned command's reach is its process group. */
function tokenHolders(owned: Owned): number[] {
  const { token, variable } = owned;
  if (!token || process.platform !== "linux") return [];
  return readdirSync("/proc")
    .filter((entry) => /^\d+$/.test(entry) && ownerTokens(entry, variable).includes(token))
    .map(Number);
}

/** What signals and retirement reach: the command's own group, or its leader inside an owner's group. */
interface Owned {
  readonly pid: number;
  readonly token: string | undefined;
  /** The environment variable that carries the token. */
  readonly variable: string;
  readonly group: boolean;
}

/** The process group of a live process, or `undefined` once it has exited. */
function processGroup(pid: number): number | undefined {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "latin1");
  } catch {
    return undefined;
  }
  // The command name in parentheses may contain spaces; state, ppid and pgrp follow it.
  const [, , pgrp] = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
  return Number(pgrp);
}

/** Whether the command's first signal (its group, or its leader alone) already reached `pid`. */
function reachedByFirst(owned: Owned, pid: number): boolean {
  if (!owned.group) return pid === owned.pid;
  return processGroup(pid) === owned.pid;
}

/**
 * Deliver `signal` once to every owned process. Many programs take a second TERM or INT as an
 * order to skip their own cleanup, so a holder the group signal already reached is not signalled
 * again.
 */
function signalCommand(owned: Owned, signal: NodeJS.Signals): void {
  signalOwned(owned.group ? -owned.pid : owned.pid, signal);
  for (const holder of tokenHolders(owned))
    if (!reachedByFirst(owned, holder)) signalOwned(holder, signal);
}

/** Settles with the work's value, or `undefined` after `ms`; the timer never outlives it. */
function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(resolve, ms, undefined);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

async function retireOwned(owned: Owned, deadline: number) {
  for (;;) {
    const group = owned.group && signalOwned(-owned.pid, 0) && signalOwned(-owned.pid, "SIGKILL");
    const holders = tokenHolders(owned);
    for (const holder of holders) signalOwned(holder, "SIGKILL");
    if (!group && !holders.length) return;
    if (Date.now() >= deadline)
      throw new CommandCleanupError(
        `owned command ${owned.pid} left ${group ? "its process group" : `pids ${holders.join(", ")}`} alive; retain its scratch`,
      );
    await Bun.sleep(group ? 10 : 50);
  }
}

/** Retire descendants even when their command leader has already exited. */
export async function retireCommandGroup(pid: number): Promise<void> {
  await retireOwned(
    { pid, token: undefined, variable: OWNER_VARIABLE, group: true },
    Date.now() + RETIRE_MS,
  );
}

type Read = { text: string } | { error: unknown };
async function drainToCallback(
  stream: ReadableStream<Uint8Array>,
  onChunk: (chunk: Uint8Array) => void,
  onError?: () => void,
): Promise<Read> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { text: "" };
      if (value.byteLength > 0) onChunk(value);
    }
  } catch (error) {
    onError?.();
    await reader.cancel().catch(() => undefined);
    return { error };
  } finally {
    reader.releaseLock();
  }
}

/** Observed from creation, so a failed read never surfaces as an unhandled rejection. */
function read(
  stream: ReadableStream<Uint8Array> | undefined,
  onChunk?: (chunk: Uint8Array) => void,
  onError?: () => void,
): Promise<Read> {
  if (!stream) return Promise.resolve({ text: "" });
  if (onChunk) return drainToCallback(stream, onChunk, onError);
  return new Response(stream).text().then(
    (text) => ({ text }),
    (error: unknown) => ({ error }),
  );
}
function text(output: Read): string {
  if ("error" in output) throw output.error;
  return output.text;
}

export interface OwnedOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: string | Uint8Array<ArrayBuffer>;
  /** "pipe" captures text after the whole command has retired, so no descendant holds it open. */
  output?: "pipe" | "inherit";
  /** Optional incremental stream callbacks when `output` is `"pipe"`; avoids unbounded buffering. */
  onStdout?: (chunk: Uint8Array) => void;
  onStderr?: (chunk: Uint8Array) => void;
  signal?: AbortSignal;
  timeoutMs: number;
  /** Called when the deadline fires, before any cleanup can succeed or fail. */
  onDeadline?: () => void;
  /** Start a command's deadline after its readiness handshake, rather than spawn. */
  timeoutStartsAfter?: Promise<void>;
  /**
   * An environment variable to carry this command's token instead of the owner variable. The
   * processes the command starts then see no owner, so each owns its own commands as an
   * outermost owner would, while teardown still reaches every process carrying the marker. For
   * a test runner whose tests own commands themselves.
   */
  marker?: string;
}

export interface OwnedResult {
  exitCode: number;
  /** The deadline fired, as opposed to the caller's abort or readiness failure. */
  timedOut: boolean;
  /** Any stop: deadline, abort or readiness failure. */
  stopped: boolean;
  stdout: string;
  stderr: string;
}

export interface OwnedCommand {
  readonly pid: number;
  /** The leader's own exit, before the owner retires what it left behind. */
  readonly exited: Promise<number>;
  /** Settles only after every process the command started has retired. */
  readonly result: Promise<OwnedResult>;
}

/**
 * The one way build and test code runs a subprocess: stopped by SIGTERM then SIGKILL on deadline
 * or abort, and settled only after everything it owns (see the ownership boundary) is gone. Failure to confirm that throws `CommandCleanupError`.
 */
export function startOwned(command: readonly string[], options: OwnedOptions): OwnedCommand {
  options.signal?.throwIfAborted();
  const token = `${process.pid}.${++owned}.${randomUUID().slice(0, 8)}`;
  const inherited = process.env[OWNER_VARIABLE];
  // Only the outermost owner leaves its parent's group; see the ownership boundary above.
  const group = !inherited;
  const variable = options.marker ?? OWNER_VARIABLE;
  const carried = !options.marker && inherited ? `${inherited}:${token}` : token;
  const pipe = options.output === "pipe";
  const child = Bun.spawn(Array.from(command), {
    cwd: options.cwd,
    env: { ...(options.env ?? process.env), [variable]: carried },
    detached: group,
    stdin: options.stdin === undefined ? "ignore" : new Blob([options.stdin]),
    stdout: pipe ? "pipe" : "inherit",
    stderr: pipe ? "pipe" : "inherit",
  });
  return {
    pid: child.pid,
    exited: child.exited,
    result: settle(child, { pid: child.pid, token, variable, group }, options, pipe),
  };
}

async function settle(
  child: Bun.Subprocess,
  owned: Owned,
  options: OwnedOptions,
  pipe: boolean,
): Promise<OwnedResult> {
  let stopped = false;
  let timedOut = false;
  let finished = false;
  let readinessFailed = false;
  let readinessError: unknown;
  let killedAt: number | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const lost = Promise.withResolvers<undefined>();
  const stop = () => {
    if (stopped || finished) return;
    stopped = true;
    signalCommand(owned, "SIGTERM");
    // Let the command retire its own children, then bound one that ignores TERM.
    escalation = setTimeout(() => {
      killedAt = Date.now();
      signalCommand(owned, "SIGKILL");
      // The leader's exit and the group's retirement share one window after SIGKILL.
      escalation = setTimeout(lost.resolve, RETIRE_MS, undefined);
    }, TERM_GRACE_MS);
  };
  const stdout = read(
    pipe ? (child.stdout as ReadableStream<Uint8Array>) : undefined,
    options.onStdout,
    stop,
  );
  const stderr = read(
    pipe ? (child.stderr as ReadableStream<Uint8Array>) : undefined,
    options.onStderr,
    stop,
  );
  const expire = () => {
    if (stopped || finished) return;
    timedOut = true;
    options.onDeadline?.();
    stop();
  };
  const armTimeout = () => {
    if (!finished && !stopped) timeout = setTimeout(expire, options.timeoutMs);
  };
  if (options.timeoutStartsAfter) {
    void options.timeoutStartsAfter.then(armTimeout, (error) => {
      if (finished) return;
      readinessFailed = true;
      readinessError = error;
      stop();
    });
  } else armTimeout();
  options.signal?.addEventListener("abort", stop, { once: true });
  // Cover an abort racing spawn/listener registration.
  if (options.signal?.aborted) stop();
  const exitCode = await Promise.race([child.exited, lost.promise]);
  finished = true;
  clearTimeout(timeout);
  clearTimeout(escalation);
  options.signal?.removeEventListener("abort", stop);
  if (exitCode === undefined) {
    // A leader in uninterruptible I/O: report it rather than wait past the cleanup reserve.
    for (const holder of tokenHolders(owned)) signalOwned(holder, "SIGKILL");
    throw new CommandCleanupError(
      `owned command ${child.pid} outlived SIGKILL; retain its scratch`,
    );
  }
  // A successful leader can still have left a background consumer behind.
  await retireOwned(owned, (killedAt ?? Date.now()) + RETIRE_MS);
  if (readinessFailed) throw readinessError;
  const output = await within(Promise.all([stdout, stderr]), DRAIN_MS);
  if (!output)
    throw new CommandCleanupError(
      `owned command ${child.pid} retired, but a process outside it still holds its output`,
    );
  return { exitCode, timedOut, stopped, stdout: text(output[0]), stderr: text(output[1]) };
}

/** Run an owned command that must succeed, with inherited output. */
export async function runOwned(
  command: string[],
  options: Omit<OwnedOptions, "output" | "timeoutMs"> & { timeoutMs?: number },
): Promise<void> {
  const { exitCode, stopped } = await startOwned(command, {
    ...options,
    timeoutMs: options.timeoutMs ?? 600_000,
  }).result;
  if (exitCode !== 0 || stopped)
    throw new Error(
      `${command[0]} failed (${exitCode}${stopped ? ", interrupted or timed out" : ""})`,
    );
}
