/**
 * Canonical built-in Preview 1 default-launcher Wasm ABI inventory and static binary validator.
 * Imports only the pure wasm-format constants (no runtime/worker/linker code) so both `interrupt/`
 * and `proc/registry.ts` can verify raw VFS `\0asm` modules before irreversible exec/fork commits
 * without breaking pay-for-use loading.
 */

import {
  WASM_MEMORY_NAME,
  WasiThreads,
  WasmForkImport,
  WasmImportModule,
  WasmWaitImport,
} from "../memory/wasm-format.ts";

const I32 = 0x7f;
const I64 = 0x7e;

const WASM_SECTION = {
  Type: 1,
  Import: 2,
  Function: 3,
  Memory: 5,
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
/** Memory limits flags of a shared memory with a maximum (the threads proposal's only shared form). */
const WASM_LIMITS_SHARED_WITH_MAXIMUM = 0x03;
const WASM_HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00] as const;
const WASM_FATAL_IMPORT = "__waffle_fatal";
const START_EXPORT = "_start";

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

/** `wasi.thread-spawn(start_arg) -> tid`, served only to a threaded image. */
const WASI_THREADS_SIGNATURES: ReadonlyMap<string, WasmFunctionSignature> = new Map([
  [WasiThreads.Spawn, fn([I32])],
]);

const DEFAULT_NAMESPACES: ReadonlyMap<string, ReadonlyMap<string, WasmFunctionSignature>> = new Map(
  [
    [WasmImportModule.WasiPreview1, WASI_PREVIEW1_SIGNATURES],
    [WasmImportModule.RuntimeFs, RUNTIME_FS_SIGNATURES],
    [WasmImportModule.RuntimeProc, RUNTIME_PROC_SIGNATURES],
    [WasmImportModule.RuntimeNet, RUNTIME_NET_SIGNATURES],
    [WasiThreads.Module, WASI_THREADS_SIGNATURES],
  ],
);

/** Supervised waits: `(address, expected, timeout_ns, offset) -> result`. */
const WAIT_SIGNATURES: ReadonlyMap<string, WasmFunctionSignature> = new Map([
  [WasmWaitImport.Wait32, fn([I32, I32, I64, I32])],
  [WasmWaitImport.Wait64, fn([I32, I64, I64, I32])],
]);

/** `runtime_proc` imports only the interrupt rewriter adds; a source module never declares them. */
const REWRITER_SIGNATURES: ReadonlyMap<string, WasmFunctionSignature> = new Map([
  [WASM_FATAL_IMPORT, fn([], [I32])],
  ...WAIT_SIGNATURES,
]);

const START_SIGNATURE = fn([], []);
/** The wasi-threads entry of every image after the first: `wasi_thread_start(tid, start_arg)`. */
const THREAD_START_SIGNATURE = fn([I32, I32], []);

const defaultLauncherSummaries = new WeakMap<WebAssembly.Module, DefaultLauncherAbiSummary>();

export interface DefaultLauncherAbiOptions {
  /**
   * The bytes are the interrupt rewriter's output. Only then may they import what the rewriter
   * adds: `__waffle_fatal`, and for a threaded image the supervised waits.
   */
  readonly rewritten: boolean;
}

/** What one pass over the sections found; the module's shape is judged once it ends. */
interface AbiScan {
  types: WasmFunctionSignature[];
  readonly funcTypeIndices: number[];
  hasStart: boolean;
  exportsMemory: boolean;
  definesMemory: boolean;
  /** Imported memories; each one was checked to be the shared `env.memory`. */
  importedMemories: number;
  threadSpawn: boolean;
  readonly waits: Set<string>;
  /** The type of the exported `wasi_thread_start` function, if any. */
  threadStart: WasmFunctionSignature | undefined;
}

export function recordDefaultLauncherAbi(
  module: WebAssembly.Module,
  bytes: Uint8Array,
  rewritten: boolean,
): DefaultLauncherAbiSummary {
  const summary = inspectDefaultLauncherAbi(bytes, { rewritten });
  defaultLauncherSummaries.set(module, summary);
  return summary;
}

export function defaultLauncherAbiSummary(
  module: WebAssembly.Module,
): DefaultLauncherAbiSummary | undefined {
  return defaultLauncherSummaries.get(module);
}

/**
 * Inspect Wasm Type, Import, Function, Memory and Export sections against the built-in Preview 1
 * default-launcher contract: `_start: () -> ()` and supported function imports with exact
 * parameter and result signatures. A process image exports its linear memory. A threaded image
 * (one that imports `wasi.thread-spawn`) instead imports one shared `env.memory`, defines none,
 * and exports `wasi_thread_start: (i32, i32) -> ()`.
 */
export function inspectDefaultLauncherAbi(
  bytes: Uint8Array,
  options: DefaultLauncherAbiOptions,
): DefaultLauncherAbiSummary {
  if (bytes.byteLength < WASM_HEADER.length) {
    return { valid: false, reason: "truncated wasm header" };
  }
  for (let i = 0; i < WASM_HEADER.length; i++) {
    if (bytes[i] !== WASM_HEADER[i]) return { valid: false, reason: "invalid wasm header" };
  }
  const reader = new SectionReader(bytes, WASM_HEADER.length);
  const scan: AbiScan = {
    types: [],
    funcTypeIndices: [],
    hasStart: false,
    exportsMemory: false,
    definesMemory: false,
    importedMemories: 0,
    threadSpawn: false,
    waits: new Set(),
    threadStart: undefined,
  };
  try {
    const err = scanAbiSections(reader, bytes.byteLength, options.rewritten, scan);
    if (err !== undefined) return { valid: false, reason: err };
  } catch (error) {
    return {
      valid: false,
      reason: error instanceof Error ? error.message : "malformed wasm binary",
    };
  }
  const reason = shapeFailure(scan);
  return reason === undefined ? { valid: true } : { valid: false, reason };
}

function shapeFailure(scan: AbiScan): string | undefined {
  if (!scan.hasStart) return "guest does not export _start: () -> ()";
  return scan.threadSpawn ? threadedShapeFailure(scan) : processShapeFailure(scan);
}

function processShapeFailure(scan: AbiScan): string | undefined {
  if (scan.importedMemories) return "only a threaded guest may import env.memory";
  if (scan.waits.size) return "supervised waits require a threaded guest";
  if (!scan.exportsMemory) return "guest does not export a linear memory";
  return undefined;
}

function threadedShapeFailure(scan: AbiScan): string | undefined {
  if (scan.importedMemories !== 1 || scan.definesMemory)
    return "threaded guest must import one shared env.memory and define no memory";
  if (!wasmSignatureMatches(scan.threadStart, THREAD_START_SIGNATURE))
    return "threaded guest must export wasi_thread_start: (i32, i32) -> ()";
  if (scan.waits.size && scan.waits.size !== WAIT_SIGNATURES.size)
    return "supervised waits are imported as a pair";
  return undefined;
}

function scanAbiSections(
  reader: SectionReader,
  totalLength: number,
  rewritten: boolean,
  scan: AbiScan,
): string | undefined {
  while (reader.remaining > 0) {
    const id = reader.byte();
    const size = reader.u32();
    const end = reader.position + size;
    if (end > totalLength) return "truncated wasm section";
    const err = parseAbiSection(id, reader, rewritten, scan);
    if (err !== undefined) return err;
    reader.position = end;
  }
  return undefined;
}

function parseAbiSection(
  id: number,
  reader: SectionReader,
  rewritten: boolean,
  scan: AbiScan,
): string | undefined {
  if (id === WASM_SECTION.Type) {
    scan.types = parseTypeSection(reader);
    return undefined;
  }
  if (id === WASM_SECTION.Import) return validateImportSection(reader, scan, rewritten);
  if (id === WASM_SECTION.Function) {
    const count = reader.u32();
    for (let i = 0; i < count; i++) scan.funcTypeIndices.push(reader.u32());
    return undefined;
  }
  if (id === WASM_SECTION.Memory) {
    scan.definesMemory = reader.u32() > 0;
    return undefined;
  }
  if (id === WASM_SECTION.Export) return validateExportSection(reader, scan);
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
  scan: AbiScan,
  rewritten: boolean,
): string | undefined {
  const count = reader.u32();
  for (let i = 0; i < count; i++) {
    const mod = reader.name();
    const name = reader.name();
    const kind = reader.byte();
    const err =
      kind === WASM_IMPORT_KIND.Memory
        ? validateMemoryImport(reader, scan, mod, name)
        : validateFunctionImport(reader, scan, { mod, name, kind, rewritten });
    if (err !== undefined) return err;
  }
  return undefined;
}

function validateMemoryImport(
  reader: SectionReader,
  scan: AbiScan,
  mod: string,
  name: string,
): string | undefined {
  if (mod !== WasmImportModule.Env || name !== WASM_MEMORY_NAME)
    return `unsupported memory import ${mod}.${name}`;
  if (reader.byte() !== WASM_LIMITS_SHARED_WITH_MAXIMUM)
    return `imported ${mod}.${name} must be shared with a maximum`;
  reader.u32();
  reader.u32();
  scan.importedMemories++;
  return undefined;
}

function validateFunctionImport(
  reader: SectionReader,
  scan: AbiScan,
  entry: { mod: string; name: string; kind: number; rewritten: boolean },
): string | undefined {
  const { mod, name, kind } = entry;
  if (kind !== WASM_IMPORT_KIND.Function) {
    return `unsupported non-function import ${mod}.${name} (kind ${kind})`;
  }
  const typeIndex = reader.u32();
  scan.funcTypeIndices.push(typeIndex);
  const expected = resolveExpectedImport(mod, name, entry.rewritten);
  if (!expected) return `unsupported import ${mod}.${name}`;
  if (!wasmSignatureMatches(scan.types[typeIndex], expected)) {
    return `invalid import signature for ${mod}.${name}`;
  }
  if (mod === WasiThreads.Module) scan.threadSpawn = true;
  else if (mod === WasmImportModule.RuntimeProc && WAIT_SIGNATURES.has(name)) scan.waits.add(name);
  return undefined;
}

function resolveExpectedImport(
  mod: string,
  name: string,
  rewritten: boolean,
): WasmFunctionSignature | undefined {
  const added = mod === WasmImportModule.RuntimeProc ? REWRITER_SIGNATURES.get(name) : undefined;
  if (added) return rewritten ? added : undefined;
  return DEFAULT_NAMESPACES.get(mod)?.get(name);
}

function validateExportSection(reader: SectionReader, scan: AbiScan): string | undefined {
  const count = reader.u32();
  for (let i = 0; i < count; i++) {
    const name = reader.name();
    const kind = reader.byte();
    const index = reader.u32();
    if (kind === WASM_EXPORT_KIND.Memory) {
      if (name === WASM_MEMORY_NAME) scan.exportsMemory = true;
      continue;
    }
    const signature = exportedSignature(scan, kind, index);
    if (name === WasiThreads.Start) scan.threadStart = signature;
    if (name !== START_EXPORT) continue;
    if (kind !== WASM_EXPORT_KIND.Function) return "exported _start is not a function";
    if (!wasmSignatureMatches(signature, START_SIGNATURE))
      return "exported _start must have signature () -> ()";
    scan.hasStart = true;
  }
  return undefined;
}

function exportedSignature(
  scan: AbiScan,
  kind: number,
  index: number,
): WasmFunctionSignature | undefined {
  if (kind !== WASM_EXPORT_KIND.Function) return undefined;
  const typeIndex = scan.funcTypeIndices[index];
  return typeIndex === undefined ? undefined : scan.types[typeIndex];
}
