import { objectFreeze } from "./intrinsics.ts";
import { ExecutableFormatError } from "./start-failure.js";
import { dirname, normalize } from "../core/path.js";
import type { HostCommand, HostCommandDefinition } from "./command.js";
import { ProcessErrno, ProcessError, type ProcessContext, type ProcessHandle } from "./types.js";
import {
  EXECUTABLE_CHUNK_BYTES,
  ExecutableStagingBudget,
  MAX_REVISION_RETRIES,
  MAX_SHEBANG_DEPTH,
  parseShebang,
  readExecutableSnapshot,
  resolveExecutableLimits,
  type CanonicalExecutableFile,
  type ExecutableAdmissionLimits,
  type ExecutableChunkReader,
} from "./executable-admission.js";

export type { ExecutableAdmissionLimits, ExecutableChunkReader };

/** Page-owned registration, captured with the program, never decoded from guest metadata. */
export interface AdapterExecution {
  readonly kind: "guest" | "host";
  readonly launch: (context: ProcessContext) => ProcessHandle | Promise<ProcessHandle>;
}

export interface ExecutableMetadata {
  readonly path: string;
  readonly kind: "file" | "dir" | "symlink" | "socket";
  readonly target?: string;
  readonly mode?: number;
  readonly size?: number;
  readonly id?: bigint;
  readonly version?: bigint;
}

/** Metadata admission is separate from bounded script-prefix reads; neither owns a filesystem. */
export type ExecutableLookup = (
  path: string,
) => ExecutableMetadata | undefined | Promise<ExecutableMetadata | undefined>;
export type ExecutableRead = (
  path: string,
) => Uint8Array | undefined | Promise<Uint8Array | undefined>;

export interface ExecutableFileAdmission {
  readonly resolve: ExecutableLookup;
  readonly readChunk: ExecutableChunkReader;
  readonly compileWasm: (
    bytes: Uint8Array<ArrayBuffer>,
    assertActive: () => void,
  ) => Promise<WebAssembly.Module>;
  readonly defaultExecution: AdapterExecution;
  readonly defaultAdapter?: string;
  readonly limits?: Partial<ExecutableAdmissionLimits>;
}

const MAX_SYMLINK_EXPANSIONS = 40;
const DEFAULT_VFS_ADAPTER = "preview1";

function isCanonicalFile(file: ExecutableMetadata): file is CanonicalExecutableFile {
  return (
    file.kind === "file" &&
    typeof file.mode === "number" &&
    typeof file.size === "number" &&
    typeof file.id === "bigint" &&
    typeof file.version === "bigint"
  );
}

function rejectNonExecutableNode(file: {
  readonly kind: "file" | "dir" | "symlink" | "socket";
  readonly path: string;
}): void {
  if (file.kind === "dir") throw new ExecutableNotRunnable(file.path, true);
  if (file.kind === "socket") throw new ExecutableNotRunnable(file.path, false);
}

function symlinkTarget(file: {
  readonly kind: "file" | "dir" | "symlink" | "socket";
}): string | undefined {
  if (file.kind !== "symlink" || !("target" in file) || typeof file.target !== "string") return;
  return file.target;
}

function symlinkExpansionBlocked(
  path: string,
  seen: ReadonlySet<string>,
  expansions: number,
): boolean {
  return seen.has(path) || expansions >= MAX_SYMLINK_EXPANSIONS;
}

function shebangArgv(
  argv: readonly string[] | undefined,
  interpreter: string,
  argument: string | undefined,
  scriptName: string,
): readonly string[] | undefined {
  if (!argv) return undefined;
  const prefix = argument ? [interpreter, argument, scriptName] : [interpreter, scriptName];
  return prefix.concat(argv.slice(1));
}

export interface Executable {
  /** The loader compiles asynchronously (normally in a compiler worker). Never instantiate here. */
  module: WebAssembly.Module | (() => WebAssembly.Module | Promise<WebAssembly.Module>);
  /** Opaque guest adapter key, interpreted by the host's worker launcher, not the registry. */
  adapter: string;
  readonly execution?: AdapterExecution;
  /** True only when admission injected interruption imports. Trusted cooperative modules omit it. */
  readonly interruptible?: boolean;
}
export interface ScriptExecutable {
  readonly adapter: string;
  readonly execution?: AdapterExecution;
  readonly script: { readonly interpreter: string; readonly prepare: () => Promise<void> };
  readonly onLoad?: (
    state: { kind: "preparing" } | { kind: "loaded" } | { kind: "error"; error: unknown },
  ) => void;
}
export interface RegisteredCommand extends HostCommandDefinition {
  readonly owner?: object;
  readonly admission?: AbortSignal;
  readonly marker?: Uint8Array;
  /** A package hold released only after the callback and its admitted I/O physically settle. */
  readonly retain?: () => () => void;
}
export interface CommandExecutable {
  readonly command: RegisteredCommand;
  readonly adapter?: never;
  readonly module?: never;
}
type RegisteredModule = Readonly<Executable> & { readonly interruptible: boolean };
type RegisteredExecutable = RegisteredModule | CommandExecutable;
interface AdmittedExecutable {
  readonly entry: RegisteredExecutable;
  readonly argv?: readonly string[];
  readonly onLoad?: ScriptExecutable["onLoad"];
}

export interface ResolvedModule {
  readonly kind: "module";
  readonly module: WebAssembly.Module;
  readonly adapter: string;
  readonly execution?: AdapterExecution;
  readonly interruptible: boolean;
  readonly argv?: readonly string[];
}
export interface ResolvedCommand {
  readonly kind: "command";
  readonly run: HostCommand;
  readonly definition: RegisteredCommand;
  readonly argv?: readonly string[];
  readonly module?: never;
  readonly adapter?: never;
  readonly interruptible?: never;
}
export type ResolvedExecutable = ResolvedModule | ResolvedCommand;
export class ExecutableNotFound extends Error {
  readonly code = "ENOENT";
  constructor(name: string) {
    super(`executable not found: ${name}`);
    this.name = "ExecutableNotFound";
  }
}
export class ExecutableNotRunnable extends Error {
  constructor(
    name: string,
    directory: boolean,
    readonly code: "EACCES" | "ENOTDIR" | "ELOOP" = "EACCES",
  ) {
    super(
      code === "ENOTDIR"
        ? `not a directory in executable path: ${name}`
        : code === "ELOOP"
          ? `too many interpreter levels: ${name}`
          : directory
            ? `cannot execute directory: ${name}`
            : `file is not a registered executable: ${name}`,
    );
    this.name = "ExecutableNotRunnable";
  }
}
/** Guest programs a command tree may run: only those admitted from Wasm bytes, or compiled
 * cooperative modules as well. Neither admits a host command or a registered script. */
export type CommandPrograms = "byte-backed" | "guest";
/** Generic names -> compiled module + adapter, with one compilation per module source.
 * Instances and used workers are deliberately not cached.
 */
type AdmissionMode = "access" | "execute" | CommandPrograms;

export class ExecutableRegistry {
  private readonly entries = new Map<string, RegisteredExecutable | ScriptExecutable>();
  private readonly modules = new WeakMap<Executable["module"], Promise<WebAssembly.Module>>();
  private readonly commands = new WeakMap<RegisteredCommand["load"], Promise<HostCommand>>();
  private readonly staging: ExecutableStagingBudget | undefined;
  private readonly defaultMetadataEntry: RegisteredModule | undefined;
  /** A page runtime supplies its filesystem; standalone registries may use opaque names. */
  constructor(
    private readonly lookup?: ExecutableLookup,
    private readonly read?: ExecutableRead,
    private readonly fileAdmission?: ExecutableFileAdmission,
  ) {
    if (!fileAdmission) return;
    this.staging = new ExecutableStagingBudget(resolveExecutableLimits(fileAdmission.limits));
    this.defaultMetadataEntry = objectFreeze({
      adapter: fileAdmission.defaultAdapter ?? DEFAULT_VFS_ADAPTER,
      execution: fileAdmission.defaultExecution,
      interruptible: true,
      module: () => {
        throw new Error("ordinary filesystem executable metadata cannot be loaded directly");
      },
    });
  }
  register(name: string, executable: Executable | ScriptExecutable | CommandExecutable): void {
    if ("command" in executable) {
      if (!name || typeof executable.command.load !== "function")
        throw new TypeError("executable name and command loader are required");
      this.entries.set(name, objectFreeze({ command: executable.command }));
      return;
    }
    if (!name || !executable.adapter)
      throw new TypeError("executable and adapter names are required");
    if ("script" in executable) {
      this.entries.set(name, objectFreeze({ ...executable }));
      return;
    }
    this.entries.set(
      name,
      objectFreeze({ ...executable, interruptible: executable.interruptible ?? false }),
    );
  }
  unregister(name: string): boolean {
    return this.entries.delete(name);
  }
  has(name: string): boolean {
    return this.entries.has(name);
  }
  /** Validate live metadata and registration without loading or compiling a module. */
  async check(
    name: string,
    cwd = "/",
    assertActive: () => void = () => {},
  ): Promise<RegisteredExecutable> {
    return (await this.admit(name, cwd, assertActive, undefined, "access")).entry;
  }
  async resolve(
    name: string,
    cwd = "/",
    assertActive: () => void = () => {},
    argv?: readonly string[],
    commandPrograms?: CommandPrograms,
  ): Promise<ResolvedExecutable> {
    const admitted = await this.admit(name, cwd, assertActive, argv, commandPrograms ?? "execute");
    const entry = admitted.entry;
    assertActive();
    if ("command" in entry) return this.resolveCommand(entry, admitted.argv, assertActive);
    let pending = this.modules.get(entry.module);
    if (!pending) {
      let complete!: (module: WebAssembly.Module | PromiseLike<WebAssembly.Module>) => void;
      let reject!: (error: unknown) => void;
      pending = new Promise<WebAssembly.Module>((yes, no) => {
        complete = yes;
        reject = no;
      });
      // Publish before invoking a loader that can reenter. Invoke on this same stack,
      // so cancellation cannot slip between the liveness check and starting new work.
      this.modules.set(entry.module, pending);
      try {
        const loaded = typeof entry.module === "function" ? entry.module() : entry.module;
        complete(
          Promise.resolve(loaded).then((module) => {
            if (!(module instanceof WebAssembly.Module))
              throw new TypeError("executable loader did not return a compiled WebAssembly.Module");
            return module;
          }),
        );
      } catch (error) {
        reject(error);
      }
    }
    let module: WebAssembly.Module;
    try {
      module = await pending;
    } catch (error) {
      if (this.modules.get(entry.module) === pending) this.modules.delete(entry.module);
      admitted.onLoad?.({ kind: "error", error });
      if (error instanceof WebAssembly.CompileError)
        throw new ExecutableFormatError(error.message, { cause: error });
      throw error;
    }
    admitted.onLoad?.({ kind: "loaded" });
    assertActive();
    return {
      kind: "module",
      module,
      adapter: entry.adapter,
      ...(entry.execution ? { execution: entry.execution } : {}),
      interruptible: entry.interruptible,
      ...(admitted.argv ? { argv: admitted.argv } : {}),
    };
  }

  private async resolveCommand(
    entry: CommandExecutable,
    argv: readonly string[] | undefined,
    assertActive: () => void,
  ): Promise<ResolvedCommand> {
    const definition = entry.command;
    this.checkCommand(definition);
    let pending = this.commands.get(definition.load);
    if (!pending) {
      const result = Promise.withResolvers<HostCommand>();
      pending = result.promise;
      this.commands.set(definition.load, pending);
      try {
        result.resolve(definition.load());
      } catch (error) {
        result.reject(error);
      }
    }
    try {
      const run = await pending;
      if (typeof run !== "function") throw new TypeError("Command loader must return a function");
      assertActive();
      this.checkCommand(definition);
      return { kind: "command", run, definition, ...(argv ? { argv } : {}) };
    } catch (error) {
      if (this.commands.get(definition.load) === pending) this.commands.delete(definition.load);
      throw error;
    }
  }

  private checkCommand(definition: RegisteredCommand): void {
    if (definition.admission?.aborted) throw new Error("Program was uninstalled");
  }

  private async admit(
    name: string,
    cwd: string,
    assertActive: () => void,
    argv: readonly string[] | undefined,
    mode: AdmissionMode,
  ): Promise<AdmittedExecutable> {
    const seen = new Set<string>();
    return this.admitScript(name, cwd, assertActive, argv, mode, 0, seen, 0);
  }

  private async admitScript(
    name: string,
    cwd: string,
    assertActive: () => void,
    argv: readonly string[] | undefined,
    mode: AdmissionMode,
    depth: number,
    seen: Set<string>,
    symlinks: number,
    scriptName = name,
  ): Promise<AdmittedExecutable> {
    assertActive();
    if (!name) throw new ExecutableNotFound(name);
    const absolute = name.startsWith("/") ? name : `${cwd}/${name}`;
    const activeLookup = this.fileAdmission?.resolve ?? this.lookup;
    if (!activeLookup)
      return this.admitEntry(
        this.entries.get(name),
        name,
        cwd,
        assertActive,
        argv,
        mode,
        depth,
        seen,
        symlinks,
        scriptName,
      );
    return this.admitPath(
      activeLookup,
      absolute,
      cwd,
      assertActive,
      argv,
      mode,
      depth,
      seen,
      symlinks,
      scriptName,
    );
  }

  /** Admit one canonical pathname with a single bounded retry budget across stale markers and
   * concurrent file revisions, so retries at one path never restart recursively. */
  private async admitPath(
    activeLookup: ExecutableLookup,
    absolute: string,
    cwd: string,
    assertActive: () => void,
    argv: readonly string[] | undefined,
    mode: AdmissionMode,
    depth: number,
    seen: Set<string>,
    symlinks: number,
    scriptName: string,
  ): Promise<AdmittedExecutable> {
    const predicted = normalize(absolute);
    for (let attempt = 0; attempt < MAX_REVISION_RETRIES; attempt++) {
      // Predict the key only to snapshot its exact registration before yielding. The
      // filesystem must still walk the original path; lexical cancellation is not admission.
      const registered = this.entries.get(predicted);
      const file = await this.lookupFile(activeLookup, absolute, assertActive);
      assertActive();
      if (!file) throw new ExecutableNotFound(absolute);
      rejectNonExecutableNode(file);
      const target = symlinkTarget(file);
      if (target) {
        if (symlinkExpansionBlocked(file.path, seen, symlinks))
          throw new ExecutableNotRunnable(file.path, false, "ELOOP");
        seen.add(file.path);
        return this.admitScript(
          target.startsWith("/") ? target : `${dirname(file.path)}/${target}`,
          cwd,
          assertActive,
          argv,
          mode,
          depth,
          seen,
          symlinks + 1,
          scriptName,
        );
      }
      const resolved = file.path === predicted ? registered : this.entries.get(file.path);
      const registeredOutcome = await this.tryAdmitRegistered(
        absolute,
        file,
        resolved,
        cwd,
        assertActive,
        argv,
        mode,
        depth,
        seen,
        symlinks,
        scriptName,
      );
      if (registeredOutcome.kind === "admitted") return registeredOutcome.value;
      if (registeredOutcome.kind === "retry") continue;
      const ordinary = await this.tryAdmitOrdinary(
        absolute,
        file,
        cwd,
        assertActive,
        argv,
        mode,
        depth,
        seen,
        symlinks,
        scriptName,
      );
      if (ordinary.kind === "admitted") return ordinary.value;
    }
    throw new ProcessError(ProcessErrno.AGAIN, `executable changed during admission: ${absolute}`);
  }

  private async tryAdmitRegistered(
    absolute: string,
    file: ExecutableMetadata,
    resolved: RegisteredExecutable | ScriptExecutable | undefined,
    cwd: string,
    assertActive: () => void,
    argv: readonly string[] | undefined,
    mode: AdmissionMode,
    depth: number,
    seen: Set<string>,
    symlinks: number,
    scriptName: string,
  ): Promise<
    | { readonly kind: "admitted"; readonly value: AdmittedExecutable }
    | { readonly kind: "fallthrough" }
    | { readonly kind: "retry" }
  > {
    if (!resolved || file.kind !== "file") return { kind: "fallthrough" };
    if ("command" in resolved && resolved.command.marker) {
      const markerState = await this.matchMarker(
        absolute,
        file,
        resolved.command.marker,
        assertActive,
      );
      assertActive();
      if (markerState === "changed") return { kind: "retry" };
      if (markerState === "mismatch") return { kind: "fallthrough" };
    }
    if (mode === "byte-backed" || mode === "guest")
      return { kind: "admitted", value: this.admitGuest(resolved, file.path, argv, mode) };
    return {
      kind: "admitted",
      value: await this.admitEntry(
        resolved,
        file.path,
        cwd,
        assertActive,
        argv,
        mode,
        depth,
        seen,
        symlinks,
        scriptName,
      ),
    };
  }

  private async tryAdmitOrdinary(
    absolute: string,
    file: ExecutableMetadata,
    cwd: string,
    assertActive: () => void,
    argv: readonly string[] | undefined,
    mode: AdmissionMode,
    depth: number,
    seen: Set<string>,
    symlinks: number,
    scriptName: string,
  ): Promise<
    { readonly kind: "admitted"; readonly value: AdmittedExecutable } | { readonly kind: "retry" }
  > {
    if (!this.fileAdmission) {
      return {
        kind: "admitted",
        value: await this.admitLegacyShebang(
          absolute,
          file,
          cwd,
          assertActive,
          argv,
          mode,
          depth,
          seen,
          symlinks,
          scriptName,
        ),
      };
    }
    if (!isCanonicalFile(file) || (file.mode & 0o100) === 0)
      throw new ExecutableNotRunnable(file.path, false);
    // X_OK checks canonical metadata and execute permission only, never reading file bytes.
    if (mode === "access")
      return { kind: "admitted", value: { entry: this.defaultMetadataEntry! } };
    const snapshot = await readExecutableSnapshot(
      file,
      this.fileAdmission.readChunk,
      this.staging!,
      assertActive,
    );
    if (snapshot.kind === "changed") return { kind: "retry" };
    if (snapshot.kind === "invalid")
      throw new ExecutableFormatError(`invalid executable: ${file.path}`);
    if (snapshot.kind === "shebang") {
      // Guest-only / startCommand admission allows ordinary VFS Wasm, not shebang scripts.
      if (mode === "byte-backed" || mode === "guest")
        throw new ExecutableNotRunnable(file.path, false);
      return {
        kind: "admitted",
        value: await this.admitShebang(
          file.path,
          snapshot.shebang,
          cwd,
          assertActive,
          argv,
          mode,
          depth,
          seen,
          symlinks,
          scriptName,
        ),
      };
    }
    return {
      kind: "admitted",
      value: await this.compileOrdinaryWasm(snapshot.bytes, snapshot.release, argv, assertActive),
    };
  }

  private async admitLegacyShebang(
    absolute: string,
    file: ExecutableMetadata,
    cwd: string,
    assertActive: () => void,
    argv: readonly string[] | undefined,
    mode: AdmissionMode,
    depth: number,
    seen: Set<string>,
    symlinks: number,
    scriptName: string,
  ): Promise<AdmittedExecutable> {
    if (mode === "byte-backed" || mode === "guest")
      throw new ExecutableNotRunnable(file.path, false);
    if (file.mode !== undefined && (file.mode & 0o100) === 0)
      throw new ExecutableNotRunnable(file.path, false);
    if (!this.read) throw this.notRunnable(file.path, mode);
    if (seen.has(file.path) || depth >= MAX_SHEBANG_DEPTH)
      throw new ExecutableNotRunnable(file.path, false, "ELOOP");
    seen.add(file.path);
    const bytes = await this.read(absolute);
    assertActive();
    if (!bytes) throw new ExecutableNotFound(absolute);
    const shebang = parseShebang(bytes);
    if (!shebang) throw this.notRunnable(file.path, mode, true);
    return this.admitScript(
      shebang.interpreter,
      cwd,
      assertActive,
      shebangArgv(argv, shebang.interpreter, shebang.argument, scriptName),
      mode,
      depth + 1,
      seen,
      symlinks,
    );
  }

  private admitShebang(
    path: string,
    shebang: { readonly interpreter: string; readonly argument?: string },
    cwd: string,
    assertActive: () => void,
    argv: readonly string[] | undefined,
    mode: AdmissionMode,
    depth: number,
    seen: Set<string>,
    symlinks: number,
    scriptName: string,
  ): Promise<AdmittedExecutable> {
    if (seen.has(path) || depth >= MAX_SHEBANG_DEPTH)
      throw new ExecutableNotRunnable(path, false, "ELOOP");
    seen.add(path);
    return this.admitScript(
      shebang.interpreter,
      cwd,
      assertActive,
      shebangArgv(argv, shebang.interpreter, shebang.argument, scriptName),
      mode,
      depth + 1,
      seen,
      symlinks,
    );
  }

  private async compileOrdinaryWasm(
    bytes: Uint8Array<ArrayBuffer>,
    release: () => void,
    argv: readonly string[] | undefined,
    assertActive: () => void,
  ): Promise<AdmittedExecutable> {
    const admission = this.fileAdmission!;
    try {
      const module = await admission.compileWasm(bytes, assertActive);
      assertActive();
      const entry: RegisteredModule = objectFreeze({
        module,
        adapter: admission.defaultAdapter ?? DEFAULT_VFS_ADAPTER,
        execution: admission.defaultExecution,
        interruptible: true,
      });
      return { entry, ...(argv ? { argv } : {}) };
    } catch (error) {
      if (error instanceof WebAssembly.CompileError)
        throw new ExecutableFormatError(error.message, { cause: error });
      throw error;
    } finally {
      release();
    }
  }

  private async lookupFile(lookup: ExecutableLookup, path: string, assertActive: () => void) {
    try {
      return await lookup(path);
    } catch (error) {
      assertActive();
      const errno =
        error !== null && typeof error === "object" && "errno" in error ? error.errno : undefined;
      if (errno === 44) throw new ExecutableNotFound(path);
      if (errno === 54) throw new ExecutableNotRunnable(path, false, "ENOTDIR");
      if (errno === 32) throw new ExecutableNotRunnable(path, false, "ELOOP");
      if (errno === 2) throw new ExecutableNotRunnable(path, false, "EACCES");
      throw error;
    }
  }

  private async admitEntry(
    entry: RegisteredExecutable | ScriptExecutable | undefined,
    path: string,
    cwd: string,
    assertActive: () => void,
    argv: readonly string[] | undefined,
    mode: AdmissionMode,
    depth: number,
    seen: Set<string>,
    symlinks: number,
    scriptName: string,
  ): Promise<AdmittedExecutable> {
    if (mode === "byte-backed" || mode === "guest") return this.admitGuest(entry, path, argv, mode);
    if (!entry) throw new ExecutableNotFound(path);
    if ("script" in entry)
      return this.admitRegisteredScript(
        entry,
        path,
        cwd,
        assertActive,
        argv,
        mode,
        depth,
        seen,
        symlinks,
        scriptName,
      );
    if ("command" in entry) this.checkCommand(entry.command);
    return { entry, ...(argv ? { argv } : {}) };
  }

  private admitGuest(
    entry: RegisteredExecutable | ScriptExecutable | undefined,
    path: string,
    argv: readonly string[] | undefined,
    programs: CommandPrograms,
  ): AdmittedExecutable {
    if (
      !entry ||
      "script" in entry ||
      "command" in entry ||
      (programs === "byte-backed" && !entry.interruptible) ||
      entry.execution?.kind !== "guest"
    )
      throw new ExecutableNotRunnable(path, false);
    return { entry, ...(argv ? { argv } : {}) };
  }

  private async admitRegisteredScript(
    executable: ScriptExecutable,
    path: string,
    cwd: string,
    assertActive: () => void,
    argv: readonly string[] | undefined,
    mode: AdmissionMode,
    depth: number,
    seen: Set<string>,
    symlinks: number,
    scriptName: string,
  ): Promise<AdmittedExecutable> {
    if (seen.has(path) || depth >= MAX_SHEBANG_DEPTH)
      throw new ExecutableNotRunnable(path, false, "ELOOP");
    seen.add(path);
    const interpreter = executable.script.interpreter;
    const next = argv ? [interpreter, scriptName].concat(argv.slice(1)) : undefined;
    const admitted = await this.admitScript(
      interpreter,
      cwd,
      assertActive,
      next,
      mode,
      depth + 1,
      seen,
      symlinks,
    );
    if ("command" in admitted.entry)
      throw new ExecutableFormatError("Registered script interpreters require a Wasm module");
    const entry = objectFreeze({
      ...admitted.entry,
      adapter: executable.adapter,
      execution: executable.execution,
    });
    if (mode === "access") return { ...admitted, entry };
    const onLoad = combineLoadObservers(executable.onLoad, admitted.onLoad);
    try {
      assertActive();
      await executable.script.prepare();
      assertActive();
      return {
        ...admitted,
        entry,
        onLoad,
      };
    } catch (error) {
      onLoad?.({ kind: "error", error });
      throw error;
    }
  }

  private async matchMarker(
    path: string,
    file: ExecutableMetadata,
    marker: Uint8Array,
    assertActive: () => void,
  ): Promise<"match" | "mismatch" | "changed"> {
    if (file.size !== undefined && file.size !== marker.length) return "mismatch";
    if (this.fileAdmission && isCanonicalFile(file) && (file.mode & 0o100) !== 0) {
      return this.matchExecutableMarker(file, marker, assertActive);
    }
    if (!this.read) return "mismatch";
    let bytes: Uint8Array | undefined;
    try {
      bytes = await this.read(path);
    } catch (error) {
      assertActive();
      const errno =
        error !== null && typeof error === "object" && "errno" in error ? error.errno : undefined;
      // An unreadable replacement (for example execute-only 0100 or 0000) is not the marker.
      if (errno === 2) return "mismatch";
      if (errno === 44) throw new ExecutableNotFound(path);
      throw error;
    }
    assertActive();
    if (bytes?.length === marker.length && bytes.every((byte, index) => byte === marker[index]))
      return "match";
    return "mismatch";
  }

  private async matchExecutableMarker(
    file: CanonicalExecutableFile,
    marker: Uint8Array,
    assertActive: () => void,
  ): Promise<"match" | "mismatch" | "changed"> {
    const readChunk = this.fileAdmission!.readChunk;
    for (let offset = 0; offset < marker.length; offset += EXECUTABLE_CHUNK_BYTES) {
      assertActive();
      const length = Math.min(EXECUTABLE_CHUNK_BYTES, marker.length - offset);
      const chunk = await readChunk(file.path, file.id, file.version, offset, length);
      assertActive();
      if (!chunk || chunk.byteLength !== length) return "changed";
      for (let i = 0; i < length; i++) {
        if (chunk[i] !== marker[offset + i]) return "mismatch";
      }
    }
    return "match";
  }

  private notRunnable(path: string, mode: AdmissionMode, invalid = false): Error {
    if (mode === "access") return new ExecutableNotRunnable(path, false);
    return invalid
      ? new ExecutableFormatError(`invalid executable: ${path}`)
      : new ExecutableNotRunnable(path, false);
  }
}

function combineLoadObservers(
  first: ScriptExecutable["onLoad"],
  second: ScriptExecutable["onLoad"],
): ScriptExecutable["onLoad"] {
  if (!first) return second;
  if (!second) return first;
  return (state) => {
    try {
      second(state);
    } finally {
      first(state);
    }
  };
}
