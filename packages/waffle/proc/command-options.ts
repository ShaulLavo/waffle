import { isRuntimeTerminal } from "../core/terminal-handle.js";
import type { CommandOptions, CommandOutputOptions } from "./start-command.js";
import { CommandLeaderExit, CommandPrograms } from "./types.js";

function text(value: unknown): value is string {
  return (
    typeof value === "string" &&
    !value.includes("\0") &&
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)
  );
}

function path(value: unknown): value is string {
  return text(value) && value.startsWith("/");
}

function output(value: CommandOutputOptions | "closed" | undefined) {
  if (value === "closed" || value === undefined) return value;
  if (!value || typeof value !== "object") throw new TypeError("Invalid command output");
  const { limitBytes, onChunk } = value;
  if (limitBytes !== undefined && (!Number.isSafeInteger(limitBytes) || limitBytes < 0))
    throw new RangeError("Command output limit must be a nonnegative integer");
  if (onChunk !== undefined && typeof onChunk !== "function")
    throw new TypeError("Command output callback must be a function");
  return { limitBytes, onChunk };
}

function policies({
  programs = CommandPrograms.BYTE_BACKED,
  onLeaderExit = CommandLeaderExit.JOIN,
}: CommandOptions) {
  if (programs !== CommandPrograms.BYTE_BACKED && programs !== CommandPrograms.GUEST)
    throw new TypeError('Command programs must be "byte-backed" or "guest"');
  if (onLeaderExit !== CommandLeaderExit.JOIN && onLeaderExit !== CommandLeaderExit.STOP)
    throw new TypeError('Command onLeaderExit must be "join" or "stop"');
  return { programs, onLeaderExit };
}

function validateTerminalOption(
  terminal: CommandOptions["terminal"],
  stdout: CommandOptions["stdout"],
  stderr: CommandOptions["stderr"],
): NonNullable<CommandOptions["terminal"]> {
  const value = terminal ?? false;
  const hostTerminal = isRuntimeTerminal(value);
  if (typeof value !== "boolean" && !hostTerminal)
    throw new TypeError("Command terminal must be a boolean or RuntimeTerminal");
  if (hostTerminal && (typeof stdout === "object" || typeof stderr === "object"))
    throw new TypeError(
      "Command stdout/stderr capture cannot be combined with a RuntimeTerminal; read tty.output instead",
    );
  return value;
}

export function snapshotCommand(executable: string, options: CommandOptions): CommandOptions {
  if (options?.filesystem !== "runtime-root")
    throw new TypeError('Commands require filesystem: "runtime-root"');
  if (!path(executable)) throw new TypeError("Command executable must be an absolute path");
  const { args, cwd = "/", env, stdin, stdout, stderr, deadlineMs } = options;
  const { programs, onLeaderExit } = policies(options);
  const terminal = validateTerminalOption(options.terminal, stdout, stderr);
  if (!path(cwd)) throw new TypeError("Command cwd must be an absolute path");
  if (args !== undefined && !Array.isArray(args)) throw new TypeError("Invalid command args");
  const argv = Array.from(args ?? []);
  if (!argv.every(text)) throw new TypeError("Invalid command argument");
  if (env !== undefined && (!env || typeof env !== "object" || Array.isArray(env)))
    throw new TypeError("Invalid command environment");
  const entries = Object.entries(env ?? {});
  if (entries.some(([key, value]) => !text(key) || !text(value) || !key || key.includes("=")))
    throw new TypeError("Invalid command environment entry");
  if (
    stdin !== undefined &&
    stdin !== "closed" &&
    !(stdin instanceof Uint8Array) &&
    !(stdin instanceof ReadableStream)
  )
    throw new TypeError("Invalid command stdin");
  if (stdin instanceof ReadableStream && stdin.locked)
    throw new TypeError("Command stdin is already locked");
  if (
    deadlineMs !== undefined &&
    (!Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 0x7fffffff)
  )
    throw new RangeError("Command deadline must be between 1 and 2147483647 ms");
  return {
    filesystem: "runtime-root",
    programs,
    onLeaderExit,
    terminal,
    args: argv,
    cwd,
    env: Object.fromEntries(entries),
    stdin: stdin instanceof Uint8Array ? new Uint8Array(stdin) : stdin,
    stdout: output(stdout),
    stderr: output(stderr),
    deadlineMs,
  };
}
