/**
 * Canonical built-in Preview 1 default-launcher Wasm ABI inventory and static binary validator.
 * Imports only the pure wasm-format constants (no runtime/worker/linker code) so both `interrupt/`
 * and `proc/registry.ts` can verify raw VFS `\0asm` modules before irreversible exec/fork commits
 * without breaking pay-for-use loading.
 */

import { WASM_MEMORY_NAME, WasmForkImport, WasmImportModule } from "../memory/wasm-format.ts";

const I32 = 0x7f;
const I64 = 0x7e;

const WASM_SECTION = {
  Type: 1,
  Import: 2,
  Function: 3,
  Export: 7,
} as const;

const WASM_IMPORT_KIND = {
  Function: 0,
  Table: 1,
  Memory: 2,
  Global: 3,
  Tag: 4,
} as const;

const WASM_EXPORT_KIND = {
  Function: 0,
  Memory: 2,
} as const;

const WASM_TYPE_FUNC = 0x60;
const WASM_HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00] as const;
const WASM_FATAL_IMPORT = "__waffle_fatal";

const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface WasmFunctionSignature {
  readonly params: readonly number[];
  readonly results: readonly number[];
}

export type DefaultLauncherAbiSummary =
  | { readonly valid: true }
  | { readonly valid: false; readonly reason: string };

const fn = (params: readonly number[], results: readonly number[] = [I32]): WasmFunctionSignature =>
  Object.freeze({ params, results });

export const WASI_PREVIEW1_SIGNATURES: ReadonlyMap<string, WasmFunctionSignature> = new Map([
  ["args_sizes_get", fn([I32, I32])],
  ["args_get", fn([I32, I32])],
  ["environ_sizes_get", fn([I32, I32])],
  ["environ_get", fn([I32, I32])],
  ["clock_res_get", fn([I32, I32])],
  ["clock_time_get", fn([I32, I64, I32])],
  ["fd_advise", fn([I32, I64, I64, I32])],
  ["fd_allocate", fn([I32, I64, I64])],
  ["fd_close", fn([I32])],
  ["fd_datasync", fn([I32])],
  ["fd_sync", fn([I32])],
  ["fd_fdstat_get", fn([I32, I32])],
  ["fd_fdstat_set_flags", fn([I32, I32])],
  ["fd_fdstat_set_rights", fn([I32, I64, I64])],
  ["fd_filestat_get", fn([I32, I32])],
  ["fd_filestat_set_size", fn([I32, I64])],
  ["fd_filestat_set_times", fn([I32, I64, I64, I32])],
  ["fd_pread", fn([I32, I32, I32, I64, I32])],
  ["fd_pwrite", fn([I32, I32, I32, I64, I32])],
  ["fd_prestat_get", fn([I32, I32])],
  ["fd_prestat_dir_name", fn([I32, I32, I32])],
  ["fd_read", fn([I32, I32, I32, I32])],
  ["fd_readdir", fn([I32, I32, I32, I64, I32])],
  ["fd_renumber", fn([I32, I32])],
  ["fd_seek", fn([I32, I64, I32, I32])],
  ["fd_tell", fn([I32, I32])],
  ["fd_write", fn([I32, I32, I32, I32])],
  ["path_create_directory", fn([I32, I32, I32])],
  ["path_filestat_get", fn([I32, I32, I32, I32, I32])],
  ["path_filestat_set_times", fn([I32, I32, I32, I32, I64, I64, I32])],
  ["path_link", fn([I32, I32, I32, I32, I32, I32, I32])],
  ["path_open", fn([I32, I32, I32, I32, I32, I64, I64, I32, I32])],
  ["path_readlink", fn([I32, I32, I32, I32, I32, I32])],
  ["path_remove_directory", fn([I32, I32, I32])],
  ["path_rename", fn([I32, I32, I32, I32, I32, I32])],
  ["path_symlink", fn([I32, I32, I32, I32, I32])],
  ["path_unlink_file", fn([I32, I32, I32])],
  ["poll_oneoff", fn([I32, I32, I32, I32])],
  ["proc_exit", fn([I32], [])],
  ["proc_raise", fn([I32])],
  ["random_get", fn([I32, I32])],
  ["sched_yield", fn([])],
  ["sock_accept", fn([I32, I32, I32])],
  ["sock_recv", fn([I32, I32, I32, I32, I32, I32])],
  ["sock_send", fn([I32, I32, I32, I32, I32])],
  ["sock_shutdown", fn([I32, I32])],
]);

/** Base `runtime_fs` plus lazy libc-profile extension imports (`core/wasi.ts`, `core/wasi/libc-profile.ts`). */
export const RUNTIME_FS_SIGNATURES: ReadonlyMap<string, WasmFunctionSignature> = new Map([
  ["path_open_cooperative", fn([I32, I32, I32, I32, I32, I64, I64, I32, I64, I32])],
  ["fd_reopen_alias", fn([I32, I32, I32, I64, I32])],
  ["path_permissions_get", fn([I32, I32, I32, I32, I32])],
  ["path_filestat_set_mode", fn([I32, I32, I32, I32, I32])],
  ["fd_filestat_set_mode", fn([I32, I32])],
  ["path_realpath", fn([I32, I32, I32, I32, I32, I32])],
  ["path_probe", fn([I32, I32, I32, I32, I32])],
  ["watch_open", fn([I32, I32, I32])],
  ["watch_ready", fn([])],
  ["watch_read", fn([I32, I32, I32, I32])],
  ["watch_next", fn([I32, I32, I32, I32])],
  ["watch_close", fn([I32])],
  ["fd_flock", fn([I32, I32])],
  ["fd_lock", fn([I32, I32, I32, I32, I64, I64, I32])],
  // Lazy libc-profile extensions (`core/wasi/libc-profile.ts`):
  ["path_filestat_ext", fn([I32, I32, I32, I32, I32, I32])],
  ["fd_filestat_ext", fn([I32, I32, I32])],
  ["path_access", fn([I32, I32, I32, I32, I32])],
  ["path_open_mode", fn([I32, I32, I32, I32, I32, I64, I64, I32, I32, I32])],
  ["path_create_directory_mode", fn([I32, I32, I32, I32])],
  ["path_mkfifo", fn([I32, I32, I32, I32])],
  ["path_truncate", fn([I32, I32, I32, I64])],
  ["umask", fn([I32, I32])],
  ["chdir", fn([I32, I32])],
  ["fchdir", fn([I32])],
  ["getcwd", fn([I32, I32, I32])],
]);

export const RUNTIME_PROC_SIGNATURES: ReadonlyMap<string, WasmFunctionSignature> = new Map([
  ["getpid", fn([])],
  ["process_id", fn([])],
  ["parent_process_id", fn([])],
  ["cwd", fn([I32, I32])],
  ["exec_access", fn([I32, I32, I32, I32])],
  ["spawn", fn([I32, I32])],
  ["exec", fn([I32, I32])],
  [WasmForkImport.Begin, fn([])],
  [WasmForkImport.Exit, fn([I32])],
  [WasmForkImport.Restore, fn([])],
  ["spawn_error", fn([I32, I32, I32])],
  ["job_of", fn([I32])],
  ["pipe", fn([I32])],
  ["pipe2", fn([I32, I32])],
  ["tty_openpt", fn([I32, I32])],
  ["tty_open_peer", fn([I32, I32, I32])],
  ["tty_ioctl", fn([I32, I32, I32])],
  ["dup", fn([I32])],
  ["fd_dup", fn([I32, I32, I32])],
  ["fd_cloexec", fn([I32, I32])],
  ["fd_kind", fn([I32])],
  ["inherited_fd", fn([I32])],
  ["fd_reopen", fn([I32, I32, I32, I64, I32])],
  ["read", fn([I32, I32, I32])],
  ["write", fn([I32, I32, I32])],
  ["waitid", fn([I32, I32, I32, I32])],
  ["wait_job", fn([I32, I32, I32])],
  ["kill", fn([I32, I32])],
  ["kill_job", fn([I32, I32])],
  ["setpgid", fn([I32, I32])],
  ["setsid", fn([])],
  ["getpgid", fn([I32])],
  ["getsid", fn([I32])],
  ["kill_group", fn([I32, I32])],
  ["probe_process", fn([I32])],
  ["start_status", fn([I32])],
  ["release_start_status", fn([I32])],
  ["poll", fn([I32, I32, I32, I32])],
  ["interrupted", fn([])],
  ["signal", fn([I32, I32])],
  ["default_signal", fn([I32])],
  ["signal_mask", fn([I32, I32, I32])],
  ["signal_pending", fn([I32])],
  ["claim_signal", fn([I32])],
  ["sigsuspend", fn([I32, I32])],
  ["itimer_get", fn([I32, I32])],
  ["itimer_set", fn([I32, I32, I32])],
  ["timer_create", fn([I32, I32, I32, I32, I32, I32])],
  ["timer_settime", fn([I32, I32, I32, I32])],
  ["timer_gettime", fn([I32, I32])],
  ["timer_getoverrun", fn([I32])],
  ["timer_delete", fn([I32])],
  ["clock_nanosleep", fn([I32, I32, I32, I32])],
]);

/** Kernel socket imports supplied by `browser/worker/socket-abi.ts` via `process-bindings.ts`. */
export const RUNTIME_NET_SIGNATURES: ReadonlyMap<string, WasmFunctionSignature> = new Map([
  ["socket", fn([I32, I32, I32, I32])],
  ["socketpair", fn([I32, I32, I32, I32])],
  ["bind", fn([I32, I32, I32])],
  ["listen", fn([I32, I32])],
  ["connect", fn([I32, I32, I32])],
  ["accept4", fn([I32, I32, I32, I32, I32])],
  ["getsockname", fn([I32, I32, I32])],
  ["getpeername", fn([I32, I32, I32])],
  ["getsockopt", fn([I32, I32, I32, I32, I32])],
  ["setsockopt", fn([I32, I32, I32, I32, I32])],
  ["send", fn([I32, I32, I32, I32, I32])],
  ["recv", fn([I32, I32, I32, I32, I32])],
  ["sendto", fn([I32, I32, I32, I32, I32, I32, I32])],
  ["recvfrom", fn([I32, I32, I32, I32, I32, I32, I32, I32])],
  ["shutdown", fn([I32, I32])],
]);

const DEFAULT_NAMESPACES: ReadonlyMap<string, ReadonlyMap<string, WasmFunctionSignature>> = new Map(
  [
    [WasmImportModule.WasiPreview1, WASI_PREVIEW1_SIGNATURES],
    [WasmImportModule.RuntimeFs, RUNTIME_FS_SIGNATURES],
    [WasmImportModule.RuntimeProc, RUNTIME_PROC_SIGNATURES],
    [WasmImportModule.RuntimeNet, RUNTIME_NET_SIGNATURES],
  ],
);

const FATAL_SIGNATURE = fn([], [I32]);
const START_SIGNATURE = fn([], []);

const defaultLauncherSummaries = new WeakMap<WebAssembly.Module, DefaultLauncherAbiSummary>();

export function recordDefaultLauncherAbi(
  module: WebAssembly.Module,
  bytes: Uint8Array,
  allowInjectedFatal: boolean,
): DefaultLauncherAbiSummary {
  const summary = inspectDefaultLauncherAbi(bytes, { allowInjectedFatal });
  defaultLauncherSummaries.set(module, summary);
  return summary;
}

export function defaultLauncherAbiSummary(
  module: WebAssembly.Module,
): DefaultLauncherAbiSummary | undefined {
  return defaultLauncherSummaries.get(module);
}

/**
 * Inspect Wasm Type, Import, Function, and Export sections against the built-in Preview 1
 * default-launcher contract (`_start: () -> ()`, exported linear `memory`, supported function
 * imports with exact parameter/result signatures).
 */
export function inspectDefaultLauncherAbi(
  bytes: Uint8Array,
  options: { readonly allowInjectedFatal: boolean },
): DefaultLauncherAbiSummary {
  if (bytes.byteLength < WASM_HEADER.length) {
    return { valid: false, reason: "truncated wasm header" };
  }
  for (let i = 0; i < WASM_HEADER.length; i++) {
    if (bytes[i] !== WASM_HEADER[i]) return { valid: false, reason: "invalid wasm header" };
  }
  const reader = new SectionReader(bytes, WASM_HEADER.length);
  const state = {
    types: [] as WasmFunctionSignature[],
    funcTypeIndices: [] as number[],
    hasStart: false,
    hasMemory: false,
  };
  try {
    const err = scanAbiSections(reader, bytes.byteLength, options.allowInjectedFatal, state);
    if (err !== undefined) return { valid: false, reason: err };
  } catch (error) {
    return {
      valid: false,
      reason: error instanceof Error ? error.message : "malformed wasm binary",
    };
  }
  if (!state.hasStart) return { valid: false, reason: "guest does not export _start: () -> ()" };
  if (!state.hasMemory) return { valid: false, reason: "guest does not export a linear memory" };
  return { valid: true };
}

function scanAbiSections(
  reader: SectionReader,
  totalLength: number,
  allowInjectedFatal: boolean,
  state: {
    types: WasmFunctionSignature[];
    funcTypeIndices: number[];
    hasStart: boolean;
    hasMemory: boolean;
  },
): string | undefined {
  while (reader.remaining > 0) {
    const id = reader.byte();
    const size = reader.u32();
    const end = reader.position + size;
    if (end > totalLength) return "truncated wasm section";
    const err = parseAbiSection(id, reader, allowInjectedFatal, state);
    if (err !== undefined) return err;
    reader.position = end;
  }
  return undefined;
}

function parseAbiSection(
  id: number,
  reader: SectionReader,
  allowInjectedFatal: boolean,
  state: {
    types: WasmFunctionSignature[];
    funcTypeIndices: number[];
    hasStart: boolean;
    hasMemory: boolean;
  },
): string | undefined {
  if (id === WASM_SECTION.Type) {
    state.types = parseTypeSection(reader);
    return undefined;
  }
  if (id === WASM_SECTION.Import) {
    return validateImportSection(reader, state.types, state.funcTypeIndices, allowInjectedFatal);
  }
  if (id === WASM_SECTION.Function) {
    const count = reader.u32();
    for (let i = 0; i < count; i++) state.funcTypeIndices.push(reader.u32());
    return undefined;
  }
  if (id === WASM_SECTION.Export) {
    const exp = validateExportSection(reader, state.types, state.funcTypeIndices);
    if (exp.reason !== undefined) return exp.reason;
    state.hasStart = exp.hasStart;
    state.hasMemory = exp.hasMemory;
  }
  return undefined;
}

class SectionReader {
  position: number;
  readonly bytes: Uint8Array;

  constructor(bytes: Uint8Array, start: number) {
    this.bytes = bytes;
    this.position = start;
  }

  get remaining(): number {
    return this.bytes.byteLength - this.position;
  }

  byte(): number {
    const value = this.bytes[this.position++];
    if (value === undefined) throw new Error("truncated wasm section");
    return value;
  }

  u32(): number {
    let result = 0;
    let multiplier = 1;
    for (let i = 0; i < 5; i++) {
      const value = this.byte();
      if (i === 4 && value > 15) throw new Error("u32 LEB overflow");
      result += (value & 0x7f) * multiplier;
      if ((value & 0x80) === 0) return result;
      multiplier *= 128;
    }
    throw new Error("u32 LEB overflow");
  }

  name(): string {
    const length = this.u32();
    const end = this.position + length;
    if (end > this.bytes.byteLength) throw new Error("truncated wasm name");
    const slice = this.bytes.subarray(this.position, end);
    this.position = end;
    return textDecoder.decode(slice);
  }
}

function parseTypeSection(reader: SectionReader): WasmFunctionSignature[] {
  const count = reader.u32();
  const types: WasmFunctionSignature[] = [];
  for (let i = 0; i < count; i++) {
    if (reader.byte() !== WASM_TYPE_FUNC) throw new Error("unsupported non-function wasm type");
    const paramCount = reader.u32();
    const params: number[] = [];
    for (let p = 0; p < paramCount; p++) params.push(reader.byte());
    const resultCount = reader.u32();
    const results: number[] = [];
    for (let r = 0; r < resultCount; r++) results.push(reader.byte());
    types.push({ params, results });
  }
  return types;
}

function sameValTypes(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((type, index) => type === b[index]);
}

export function wasmSignatureMatches(
  actual: WasmFunctionSignature | undefined,
  expected: WasmFunctionSignature,
): boolean {
  return (
    actual !== undefined &&
    sameValTypes(actual.params, expected.params) &&
    sameValTypes(actual.results, expected.results)
  );
}

function validateImportSection(
  reader: SectionReader,
  types: readonly WasmFunctionSignature[],
  funcTypeIndices: number[],
  allowInjectedFatal: boolean,
): string | undefined {
  const count = reader.u32();
  for (let i = 0; i < count; i++) {
    const mod = reader.name();
    const name = reader.name();
    const kind = reader.byte();
    if (kind !== WASM_IMPORT_KIND.Function) {
      return `unsupported non-function import ${mod}.${name} (kind ${kind})`;
    }
    const typeIndex = reader.u32();
    funcTypeIndices.push(typeIndex);
    const expected = resolveExpectedImport(mod, name, allowInjectedFatal);
    if (!expected) return `unsupported import ${mod}.${name}`;
    if (!wasmSignatureMatches(types[typeIndex], expected)) {
      return `invalid import signature for ${mod}.${name}`;
    }
  }
  return undefined;
}

function resolveExpectedImport(
  mod: string,
  name: string,
  allowInjectedFatal: boolean,
): WasmFunctionSignature | undefined {
  if (mod === WasmImportModule.RuntimeProc && name === WASM_FATAL_IMPORT) {
    return allowInjectedFatal ? FATAL_SIGNATURE : undefined;
  }
  return DEFAULT_NAMESPACES.get(mod)?.get(name);
}

function validateExportSection(
  reader: SectionReader,
  types: readonly WasmFunctionSignature[],
  funcTypeIndices: readonly number[],
): { readonly hasStart: boolean; readonly hasMemory: boolean; readonly reason?: string } {
  const count = reader.u32();
  let hasStart = false;
  let hasMemory = false;
  for (let i = 0; i < count; i++) {
    const name = reader.name();
    const kind = reader.byte();
    const index = reader.u32();
    if (name === "_start") {
      if (kind !== WASM_EXPORT_KIND.Function) {
        return { hasStart: false, hasMemory, reason: "exported _start is not a function" };
      }
      const typeIndex = funcTypeIndices[index];
      if (typeIndex === undefined || !wasmSignatureMatches(types[typeIndex], START_SIGNATURE)) {
        return {
          hasStart: false,
          hasMemory,
          reason: "exported _start must have signature () -> ()",
        };
      }
      hasStart = true;
    } else if (name === WASM_MEMORY_NAME && kind === WASM_EXPORT_KIND.Memory) {
      hasMemory = true;
    }
  }
  return { hasStart, hasMemory };
}
