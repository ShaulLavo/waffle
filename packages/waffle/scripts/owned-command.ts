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
 * Every owned command and its descendants inherit their owners' tokens. Process groups do not
 * nest, so a nested owner's own group or a `setsid` descendant leaves the outer group; the token
 * still names it to every owner above it.
 */
const OWNER_VARIABLE = "WAFFLE_OWNED_COMMAND";
let owned = 0;

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function ownerTokens(pid: string): string[] {
  let environ: string;
  try {
    environ = readFileSync(`/proc/${pid}/environ`, "latin1");
  } catch {
    // Exited, a zombie's empty environment, or another user's process: none carry our tokens.
    return [];
  }
  const prefix = `${OWNER_VARIABLE}=`;
  const variable = environ.split("\0").find((entry) => entry.startsWith(prefix));
  return variable ? variable.slice(prefix.length).split(":") : [];
}

/** Linux only: elsewhere an owned command's reach is its process group. */
function tokenHolders(token: string | undefined): number[] {
  if (!token || process.platform !== "linux") return [];
  return readdirSync("/proc")
    .filter((entry) => /^\d+$/.test(entry) && ownerTokens(entry).includes(token))
    .map(Number);
}

function killHolder(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

async function retireOwned(pid: number, token: string | undefined): Promise<void> {
  const deadline = Date.now() + RETIRE_MS;
  for (;;) {
    const group = signalGroup(pid, 0) && signalGroup(pid, "SIGKILL");
    const holders = tokenHolders(token);
    for (const holder of holders) killHolder(holder);
    if (!group && !holders.length) return;
    if (Date.now() >= deadline)
      throw new CommandCleanupError(
        `owned command ${pid} left ${group ? "its process group" : `pids ${holders.join(", ")}`} alive; retain its scratch`,
      );
    await Bun.sleep(group ? 10 : 50);
  }
}

/** Retire descendants even when their command leader has already exited. */
export async function retireCommandGroup(pid: number): Promise<void> {
  await retireOwned(pid, undefined);
}

export interface OwnedOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: string | Uint8Array<ArrayBuffer>;
  /** "pipe" captures text after the whole command has retired, so no descendant holds it open. */
  output?: "pipe" | "inherit";
  signal?: AbortSignal;
  timeoutMs: number;
  /** Start a command's deadline after its readiness handshake, rather than spawn. */
  timeoutStartsAfter?: Promise<void>;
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
 * The one way build and test code runs a subprocess: in its own process group, stopped by
 * SIGTERM then SIGKILL on deadline or abort, and settled only after the group and any escaped
 * descendants are gone. Failure to confirm that throws `CommandCleanupError`.
 */
export function startOwned(command: readonly string[], options: OwnedOptions): OwnedCommand {
  options.signal?.throwIfAborted();
  const token = `${process.pid}.${++owned}.${randomUUID().slice(0, 8)}`;
  const inherited = process.env[OWNER_VARIABLE];
  const pipe = options.output === "pipe";
  const child = Bun.spawn(Array.from(command), {
    cwd: options.cwd,
    env: {
      ...(options.env ?? process.env),
      [OWNER_VARIABLE]: inherited ? `${inherited}:${token}` : token,
    },
    detached: true,
    stdin: options.stdin === undefined ? "ignore" : new Blob([options.stdin]),
    stdout: pipe ? "pipe" : "inherit",
    stderr: pipe ? "pipe" : "inherit",
  });
  const stdout = pipe ? new Response(child.stdout).text() : Promise.resolve("");
  const stderr = pipe ? new Response(child.stderr).text() : Promise.resolve("");
  return {
    pid: child.pid,
    exited: child.exited,
    result: settle(child, token, options, stdout, stderr),
  };
}

async function settle(
  child: Bun.Subprocess,
  token: string,
  options: OwnedOptions,
  stdout: Promise<string>,
  stderr: Promise<string>,
): Promise<OwnedResult> {
  let stopped = false;
  let timedOut = false;
  let finished = false;
  let readinessFailed = false;
  let readinessError: unknown;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (stopped || finished) return;
    stopped = true;
    signalGroup(child.pid, "SIGTERM");
    // Let the command retire its own children, then bound one that ignores TERM.
    escalation = setTimeout(() => signalGroup(child.pid, "SIGKILL"), TERM_GRACE_MS);
  };
  const expire = () => {
    if (!stopped && !finished) timedOut = true;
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
  let exitCode: number;
  try {
    exitCode = await child.exited;
  } finally {
    finished = true;
    if (timeout) clearTimeout(timeout);
    options.signal?.removeEventListener("abort", stop);
    if (escalation) clearTimeout(escalation);
    // A successful leader can still have left a background consumer behind.
    await retireOwned(child.pid, token);
  }
  if (readinessFailed) throw readinessError;
  const output = await Promise.race([
    Promise.all([stdout, stderr]),
    Bun.sleep(DRAIN_MS).then(() => undefined),
  ]);
  if (!output)
    throw new CommandCleanupError(
      `owned command ${child.pid} retired, but a process outside it still holds its output`,
    );
  return { exitCode, timedOut, stopped, stdout: output[0], stderr: output[1] };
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
