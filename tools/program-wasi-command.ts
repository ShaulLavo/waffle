import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { WASI } from "node:wasi";
import {
  blockedPendingSignals,
  changeSignalMask,
  createSignalState,
  publishSignal,
  setSignalDisposition,
  signalDisposition,
  signalMask,
  takeSignal,
} from "../packages/waffle/proc/signals.ts";
import { ProcessError } from "../packages/waffle/proc/types.ts";

const EFAULT = 21;
const EINVAL = 28;
const ENOSYS = 52;
const ENOTTY = 59;
const unsupported = () => ENOSYS;

/**
 * The `runtime_fs` imports of Waffle's libc profile (`waffle-command-cwd.o`) for a stock host,
 * which keeps no modes, owners or umask. Each reports `ENOSYS`, and libc falls back to plain
 * Preview 1: the host's default creation modes, no ownership, and a fixed `022` umask.
 */
export const stockRuntimeFs = {
  umask: unsupported,
  path_open_mode: unsupported,
  path_create_directory_mode: unsupported,
  fd_filestat_ext: unsupported,
  path_filestat_ext: unsupported,
  path_access: unsupported,
  fd_filestat_set_mode: unsupported,
  path_filestat_set_mode: unsupported,
  chdir: unsupported,
  fchdir: unsupported,
  getcwd: unsupported,
};

export function commandCwdImport(memory: () => WebAssembly.Memory, cwd: string) {
  if (!cwd.startsWith("/") || cwd.includes("\0") || !cwd.isWellFormed())
    throw new Error("Expected an absolute, well-formed guest cwd without NUL bytes");
  const bytes = new TextEncoder().encode(cwd);
  return (ptr: number, capacity: number): number => {
    ptr >>>= 0;
    capacity >>>= 0;
    const buffer = memory().buffer;
    if (ptr + capacity > buffer.byteLength) return -EFAULT;
    if (capacity >= bytes.length) new Uint8Array(buffer, ptr, bytes.length).set(bytes);
    return bytes.length;
  };
}

/** A command ended by a signal's default action. Its shell status is `128 + signal`. */
export class CommandSignalExit extends Error {
  readonly signal: number;
  readonly status: number;
  constructor(signal: number) {
    super(`terminated by signal ${signal}`);
    this.signal = signal;
    this.status = 128 + signal;
  }
}

function signalResult(run: () => number): number {
  try {
    return run();
  } catch (error) {
    if (error instanceof ProcessError) return -error.errno;
    throw error;
  }
}

/**
 * `runtime_proc.signal`, `signal_mask` and `signal_pending` for one command outside Waffle,
 * over the kernel's own signal cells. Waffle's libc links them for `abort()` and the POSIX
 * signal calls. A default action that ends the command throws `CommandSignalExit`.
 */
export function commandSignalImports(memory: () => WebAssembly.Memory) {
  const state = createSignalState();
  const view = (ptr: number) => {
    ptr >>>= 0;
    const buffer = memory().buffer;
    if (ptr + 8 > buffer.byteLength) return undefined;
    return new DataView(buffer, ptr, 8);
  };
  return {
    signal(signal: number, mode: number): number {
      if (signal === 0 && mode === 0) return takeSignal(state);
      if (signal === 0 && mode === 4) return 0;
      return signalResult(() => {
        if (mode === 5) return signalDisposition(state, signal);
        if (mode === 3) {
          if (publishSignal(state, signal) === "default") throw new CommandSignalExit(signal);
          return 0;
        }
        if (mode !== 0 && mode !== 1 && mode !== 2) return -EINVAL;
        if (setSignalDisposition(state, signal, mode)) throw new CommandSignalExit(signal);
        return 0;
      });
    },
    signal_mask(how: number, setPtr: number, oldPtr: number): number {
      const old = oldPtr === 0 ? undefined : view(oldPtr);
      const set = setPtr === 0 ? undefined : view(setPtr);
      if ((oldPtr !== 0 && !old) || (setPtr !== 0 && !set)) return -EFAULT;
      return signalResult(() => {
        const change = set
          ? changeSignalMask(state, how, set.getBigUint64(0, true))
          : { previous: signalMask(state), fatal: 0 };
        old?.setBigUint64(0, change.previous, true);
        if (change.fatal) throw new CommandSignalExit(change.fatal);
        return 0;
      });
    },
    signal_pending(ptr: number): number {
      const target = view(ptr);
      if (!target) return -EFAULT;
      target.setBigUint64(0, blockedPendingSignals(state), true);
      return 0;
    },
  };
}

/** The `runtime_proc` namespace a Waffle command needs outside Waffle: its cwd, signals, and TTY stubs. */
export function commandProcessImports(memory: () => WebAssembly.Memory, cwd: string) {
  return {
    cwd: commandCwdImport(memory, cwd),
    ...commandSignalImports(memory),
    tty_openpt: () => -ENOSYS,
    tty_open_peer: () => -ENOSYS,
    tty_ioctl: () => -ENOTTY,
  };
}

interface WasiCommandOptions {
  readonly cwd: string;
  readonly args: string[];
  readonly env: Readonly<Record<string, string>>;
  readonly preopens: Readonly<Record<string, string>>;
}

export function runWasiCommand(module: WebAssembly.Module, options: WasiCommandOptions): number {
  const { args, env, preopens, cwd } = options;
  const wasi = new WASI({ version: "preview1", args, env, preopens, returnOnExit: true });
  let memory: WebAssembly.Memory | undefined;
  const runtimeProc = commandProcessImports(() => {
    if (!memory) throw new Error("WASI command memory is required before runtime_proc");
    return memory;
  }, cwd);
  const instance = new WebAssembly.Instance(module, {
    ...wasi.getImportObject(),
    runtime_proc: runtimeProc,
    runtime_fs: stockRuntimeFs,
  });
  if (!(instance.exports.memory instanceof WebAssembly.Memory))
    throw new Error("Expected a WASI command exporting memory");
  memory = instance.exports.memory;
  try {
    return wasi.start(instance);
  } catch (error) {
    if (error instanceof CommandSignalExit) return error.status;
    throw error;
  }
}

function assignments(values: readonly string[], option: string): Record<string, string> {
  return Object.fromEntries(
    values.map((pair) => {
      const separator = pair.indexOf("=");
      if (separator < 1) throw new Error(`Expected ${option} NAME=VALUE`);
      return [pair.slice(0, separator), pair.slice(separator + 1)];
    }),
  );
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      cwd: { type: "string", default: "/" },
      argv0: { type: "string" },
      env: { type: "string", multiple: true, default: [] },
      dir: { type: "string", multiple: true, default: [] },
    },
  });
  const [path, ...args] = positionals;
  if (!path) throw new Error("Pass -- COMMAND.wasm [ARG ...]");
  const module = new WebAssembly.Module(readFileSync(path));
  process.exitCode = runWasiCommand(module, {
    cwd: values.cwd,
    args: [values.argv0 ?? path].concat(args),
    env: assignments(values.env, "--env"),
    preopens: assignments(values.dir, "--dir"),
  });
}
