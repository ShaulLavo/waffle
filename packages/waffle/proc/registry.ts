import { ExecutableFormatError } from "./start-failure.js";
import { dirname, normalize } from "../core/path.js";
import type { HostCommand, HostCommandDefinition } from "./command.js";
import type { ProcessContext, ProcessHandle } from "./types.js";
import type { ExecutableCwdContext } from "../vfs/types.js";
import { threadModuleDeclaration } from "../memory/declarations.js";

/** Page-owned registration, captured with the program, never decoded from guest metadata. */
export interface AdapterExecution {
  readonly kind: "guest" | "host";
  readonly launch: (context: ProcessContext) => ProcessHandle | Promise<ProcessHandle>;
  /**
   * Threaded images: `refuse` for a launcher with no thread worker route, `interpreter` for a
   * script launcher that runs the runtime's own dispatch to its interpreter's adapter.
   */
  readonly threads?: "refuse" | "interpreter";
}

type ExecutableLookupResult = { readonly path: string } & (
  | { readonly kind: "file"; readonly executable: boolean }
  | { readonly kind: "dir" | "socket" | "other" }
  | { readonly kind: "symlink"; readonly target?: string }
);

/** Metadata admission is separate from bounded script-prefix reads; neither owns a filesystem. */
export type ExecutableLookup = (
  path: string,
  cwdContext?: ExecutableCwdContext,
) => ExecutableLookupResult | undefined | Promise<ExecutableLookupResult | undefined>;
export type ExecutableRead = (
  path: string,
  cwdContext?: ExecutableCwdContext,
) => Uint8Array | undefined | Promise<Uint8Array | undefined>;

const MAX_SHEBANG_DEPTH = 4;
const MAX_SHEBANG_BYTES = 256;
const MAX_SYMLINK_EXPANSIONS = 40;

function rejectNonExecutableNode(file: ExecutableLookupResult): void {
  if (file.kind === "dir") throw new ExecutableNotRunnable(file.path, true);
  if (file.kind === "socket" || file.kind === "other")
    throw new ExecutableNotRunnable(file.path, false);
  if (file.kind === "file" && !file.executable) throw new ExecutableNotRunnable(file.path, false);
}

function symlinkTarget(file: ExecutableLookupResult): string | undefined {
  if (file.kind !== "symlink" || typeof file.target !== "string") return;
  return file.target;
}

function symlinkExpansionBlocked(
  path: string,
  seen: ReadonlySet<string>,
  expansions: number,
): boolean {
  return seen.has(path) || expansions >= MAX_SYMLINK_EXPANSIONS;
}

/** The registered interpreter that admission selected for a script, carried to its launch. */
export interface AdmittedInterpreter {
  readonly adapter: string;
  /** Unset for a standalone registry's named adapter; only built-in dispatch requires it. */
  readonly execution?: AdapterExecution;
  /** Set when the interpreter is itself a registered script. */
  readonly interpreter?: AdmittedInterpreter;
}

export interface Executable {
  /** The loader compiles asynchronously (normally in a compiler worker). Never instantiate here. */
  module: WebAssembly.Module | (() => WebAssembly.Module | Promise<WebAssembly.Module>);
  /** Opaque guest adapter key, interpreted by the host's worker launcher, not the registry. */
  adapter: string;
  readonly execution?: AdapterExecution;
  /** True only when admission injected interruption imports. Trusted cooperative modules omit it. */
  readonly interruptible?: boolean;
  /** Script admission only: the interpreter registration whose module this entry runs. */
  readonly interpreter?: AdmittedInterpreter;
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

interface ResolvedModule {
  readonly kind: "module";
  readonly module: WebAssembly.Module;
  readonly adapter: string;
  readonly execution?: AdapterExecution;
  readonly interruptible: boolean;
  readonly interpreter?: AdmittedInterpreter;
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
function notRunnableMessage(
  name: string,
  directory: boolean,
  code: ExecutableNotRunnable["code"],
): string {
  if (code === "ENOTDIR") return `not a directory in executable path: ${name}`;
  if (code === "ELOOP") return `too many interpreter levels: ${name}`;
  return directory
    ? `cannot execute directory: ${name}`
    : `file is not a registered executable: ${name}`;
}
export class ExecutableNotRunnable extends Error {
  constructor(
    name: string,
    directory: boolean,
    readonly code: "EACCES" | "ENOTDIR" | "ELOOP" = "EACCES",
  ) {
    super(notRunnableMessage(name, directory, code));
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

export interface ExecutableResolveOptions {
  readonly refuseHosted?: boolean;
  readonly signal?: AbortSignal;
}

interface AsyncWaiter<T> {
  resolve(value: T): void;
  reject(error: unknown): void;
}

interface SharedAsyncLoad<T> {
  settled: boolean;
  value?: T;
  hasError: boolean;
  error?: unknown;
  readonly waiters: Set<AsyncWaiter<T>>;
}

export class ExecutableRegistry {
  private readonly entries = new Map<string, RegisteredExecutable | ScriptExecutable>();
  private readonly modules = new WeakMap<Executable["module"], Promise<WebAssembly.Module>>();
  private readonly sharedLoads = new WeakMap<Promise<unknown>, SharedAsyncLoad<unknown>>();
  private readonly commands = new WeakMap<RegisteredCommand["load"], Promise<HostCommand>>();
  /** A page runtime supplies its filesystem; standalone registries may use opaque names. */
  constructor(
    private readonly lookup?: ExecutableLookup,
    private readonly read?: ExecutableRead,
  ) {}
  register(name: string, executable: Executable | ScriptExecutable | CommandExecutable): void {
    if ("command" in executable) {
      if (!name || typeof executable.command.load !== "function")
        throw new TypeError("executable name and command loader are required");
      this.entries.set(name, Object.freeze({ command: executable.command }));
      return;
    }
    if (!name || !executable.adapter)
      throw new TypeError("executable and adapter names are required");
    if ("script" in executable) {
      this.entries.set(name, Object.freeze({ ...executable }));
      return;
    }
    this.entries.set(
      name,
      Object.freeze({ ...executable, interruptible: executable.interruptible ?? false }),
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
    cwd: string | null = "/",
    assertActive: () => void = () => {},
  ): Promise<RegisteredExecutable> {
    return (await this.admit(name, cwd, assertActive, undefined, "access")).entry;
  }
  /** Admits an execution: prepares the image, then checks it against the selected launcher. */
  async resolve(
    name: string,
    cwd: string | null = "/",
    assertActive: () => void = () => {},
    argv?: readonly string[],
    commandPrograms?: CommandPrograms,
    searchPath?: string,
    cwdContext?: ExecutableCwdContext,
    options?: ExecutableResolveOptions,
  ): Promise<ResolvedExecutable> {
    const resolved = await this.prepare(
      name,
      cwd,
      assertActive,
      argv,
      commandPrograms,
      searchPath,
      cwdContext,
      options,
    );
    if (
      resolved.kind === "module" &&
      resolved.execution?.threads === "refuse" &&
      threadModuleDeclaration(resolved.module)
    )
      throw new ExecutableFormatError(
        `${name} is a threaded Preview 1 program; the default launcher cannot start threads`,
      );
    return resolved;
  }
  /** Loads and compiles through the shared module cache without admitting an execution. */
  async prepare(
    name: string,
    cwd: string | null = "/",
    assertActive: () => void = () => {},
    argv?: readonly string[],
    commandPrograms?: CommandPrograms,
    searchPath?: string,
    cwdContext?: ExecutableCwdContext,
    options?: ExecutableResolveOptions,
  ): Promise<ResolvedExecutable> {
    const signal = options?.signal;
    const admitted = await this.admit(
      name,
      cwd,
      assertActive,
      argv,
      commandPrograms ?? "execute",
      searchPath,
      cwdContext,
      signal,
    );
    const entry = admitted.entry;
    assertActive();
    if ("command" in entry) {
      if (options?.refuseHosted)
        throw new ExecutableFormatError(`${name} is a hosted command; unsupported in fork exec`);
      return this.resolveCommand(entry, admitted.argv, assertActive);
    }
    const pending = this.getOrStartModuleLoad(entry.module);
    let module: WebAssembly.Module;
    try {
      module = await this.awaitSharedLoad(pending, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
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
      ...(entry.interpreter ? { interpreter: entry.interpreter } : {}),
      ...(admitted.argv ? { argv: admitted.argv } : {}),
    };
  }

  private getOrStartModuleLoad(source: Executable["module"]): Promise<WebAssembly.Module> {
    const existing = this.modules.get(source);
    if (existing) return existing;
    let complete!: (module: WebAssembly.Module | PromiseLike<WebAssembly.Module>) => void;
    let reject!: (error: unknown) => void;
    const pending = new Promise<WebAssembly.Module>((yes, no) => {
      complete = yes;
      reject = no;
    });
    // Evict failed shared loads unconditionally here so an abort by the last waiter cannot leave a
    // stale rejection cached for the next live resolve.
    this.attachSharedLoad(pending, () => {
      if (this.modules.get(source) === pending) this.modules.delete(source);
    });
    // Publish before invoking a loader that can reenter. Invoke on this same stack,
    // so cancellation cannot slip between the liveness check and starting new work.
    this.modules.set(source, pending);
    try {
      const loaded = typeof source === "function" ? source() : source;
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
    return pending;
  }

  private attachSharedLoad<T>(pending: Promise<T>, onReject?: () => void): SharedAsyncLoad<T> {
    const existing = this.sharedLoads.get(pending);
    if (existing) return existing as SharedAsyncLoad<T>;
    const load: SharedAsyncLoad<T> = { settled: false, hasError: false, waiters: new Set() };
    this.sharedLoads.set(pending, load as SharedAsyncLoad<unknown>);
    // Attach one shared settlement observer; cancelled per-image waiters unsubscribe from
    // `load.waiters` so `pending` retains no reference to stopped images or their closures.
    pending.then(
      (value) => {
        load.settled = true;
        load.value = value;
        const waiters = Array.from(load.waiters);
        load.waiters.clear();
        for (const waiter of waiters) waiter.resolve(value);
      },
      (error: unknown) => {
        load.settled = true;
        load.hasError = true;
        load.error = error;
        onReject?.();
        const waiters = Array.from(load.waiters);
        load.waiters.clear();
        for (const waiter of waiters) waiter.reject(error);
      },
    );
    return load;
  }

  private awaitSharedLoad<T>(pending: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    if (!signal) return pending;
    if (signal.aborted) return Promise.reject(signal.reason);
    const load = this.sharedLoads.get(pending) as SharedAsyncLoad<T> | undefined;
    if (!load) return pending;
    if (load.settled) {
      return load.hasError ? Promise.reject(load.error) : Promise.resolve(load.value as T);
    }
    const deferred = Promise.withResolvers<T>();
    const onAbort = () => {
      load.waiters.delete(waiter);
      deferred.reject(signal.reason);
    };
    const waiter: AsyncWaiter<T> = {
      resolve: (value) => {
        signal.removeEventListener("abort", onAbort);
        deferred.resolve(value);
      },
      reject: (error) => {
        signal.removeEventListener("abort", onAbort);
        deferred.reject(error);
      },
    };
    load.waiters.add(waiter);
    signal.addEventListener("abort", onAbort, { once: true });
    return deferred.promise;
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
    cwd: string | null,
    assertActive: () => void,
    argv: readonly string[] | undefined,
    mode: AdmissionMode,
    searchPath?: string,
    cwdContext?: ExecutableCwdContext,
    signal?: AbortSignal,
  ): Promise<AdmittedExecutable> {
    if (searchPath !== undefined && name && !name.includes("/")) {
      return this.admitFromSearchPath(
        name,
        cwd,
        searchPath,
        assertActive,
        argv,
        mode,
        cwdContext,
        signal,
      );
    }
    const seen = new Set<string>();
    return this.admitScript(
      name,
      cwd,
      assertActive,
      argv,
      mode,
      0,
      seen,
      0,
      name,
      cwdContext,
      signal,
    );
  }

  private async admitFromSearchPath(
    name: string,
    cwd: string | null,
    searchPath: string,
    assertActive: () => void,
    argv: readonly string[] | undefined,
    mode: AdmissionMode,
    cwdContext?: ExecutableCwdContext,
    signal?: AbortSignal,
  ): Promise<AdmittedExecutable> {
    const dirs = searchPath.split(":");
    let denied: ExecutableNotRunnable | undefined;
    for (let index = 0; index < dirs.length; index++) {
      const dir = dirs[index]!;
      if (cwdContext === undefined && cwd === null && !dir.startsWith("/")) continue;
      const candidate = joinSearchCandidate(dir, name);
      const outcome = await this.trySearchCandidate(
        candidate,
        cwd,
        assertActive,
        argv,
        mode,
        cwdContext,
        signal,
      );
      if (outcome.kind === "admitted") return outcome.value;
      if (outcome.kind === "denied") denied ??= outcome.error;
    }
    if (denied) throw denied;
    throw new ExecutableNotFound(name);
  }

  private async trySearchCandidate(
    candidate: string,
    cwd: string | null,
    assertActive: () => void,
    argv: readonly string[] | undefined,
    mode: AdmissionMode,
    cwdContext?: ExecutableCwdContext,
    signal?: AbortSignal,
  ): Promise<
    | { readonly kind: "admitted"; readonly value: AdmittedExecutable }
    | { readonly kind: "denied"; readonly error: ExecutableNotRunnable }
    | { readonly kind: "missing" }
  > {
    try {
      const value = await this.admitScript(
        candidate,
        cwd,
        assertActive,
        argv,
        mode,
        0,
        new Set(),
        0,
        candidate,
        cwdContext,
        signal,
      );
      return { kind: "admitted", value };
    } catch (error) {
      assertActive();
      if (error instanceof ExecutableNotFound) return { kind: "missing" };
      if (error instanceof ExecutableNotRunnable && error.code === "ENOTDIR") {
        return { kind: "missing" };
      }
      if (error instanceof ExecutableNotRunnable && error.code === "EACCES") {
        return { kind: "denied", error };
      }
      throw error;
    }
  }

  private async admitScript(
    name: string,
    cwd: string | null,
    assertActive: () => void,
    argv: readonly string[] | undefined,
    mode: AdmissionMode,
    depth: number,
    seen: Set<string>,
    symlinks: number,
    scriptName = name,
    cwdContext?: ExecutableCwdContext,
    signal?: AbortSignal,
  ): Promise<AdmittedExecutable> {
    assertActive();
    if (!name) throw new ExecutableNotFound(name);
    const isAbsolute = name.startsWith("/");
    if (!isAbsolute && cwdContext === undefined && cwd === null) throw new ExecutableNotFound(name);
    const activeCwdContext = isAbsolute ? undefined : cwdContext;
    const lookupPath = isAbsolute || activeCwdContext !== undefined ? name : `${cwd}/${name}`;
    if (!this.lookup)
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
        cwdContext,
        signal,
      );
    // Predict the key only to snapshot its exact registration before yielding. The
    // filesystem must still walk the original path; lexical cancellation is not admission.
    const predicted = activeCwdContext === undefined ? normalize(lookupPath) : undefined;
    const registered = predicted === undefined ? undefined : this.entries.get(predicted);
    const file = await this.lookupFile(this.lookup, lookupPath, activeCwdContext, assertActive);
    assertActive();
    if (!file) throw new ExecutableNotFound(lookupPath);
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
        cwdContext,
        signal,
      );
    }
    const resolved = file.path === predicted ? registered : this.entries.get(file.path);
    if (mode === "byte-backed" || mode === "guest")
      return this.admitGuest(file.kind === "file" ? resolved : undefined, file.path, argv, mode);
    const admitted =
      resolved &&
      !(
        "command" in resolved &&
        resolved.command.marker &&
        !(await this.matchesMarker(lookupPath, resolved.command.marker, activeCwdContext))
      );
    assertActive();
    if (admitted && resolved && file.kind === "file")
      return this.admitEntry(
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
        cwdContext,
        signal,
      );
    return this.admitShebang(
      lookupPath,
      file.path,
      cwd,
      assertActive,
      argv,
      mode,
      depth,
      seen,
      symlinks,
      scriptName,
      activeCwdContext,
      cwdContext,
      signal,
    );
  }

  private async admitShebang(
    lookupPath: string,
    canonicalPath: string,
    cwd: string | null,
    assertActive: () => void,
    argv: readonly string[] | undefined,
    mode: AdmissionMode,
    depth: number,
    seen: Set<string>,
    symlinks: number,
    scriptName: string,
    readCwdContext: ExecutableCwdContext | undefined,
    cwdContext: ExecutableCwdContext | undefined,
    signal?: AbortSignal,
  ): Promise<AdmittedExecutable> {
    if (!this.read) throw this.notRunnable(canonicalPath, mode);
    if (seen.has(canonicalPath) || depth >= MAX_SHEBANG_DEPTH)
      throw new ExecutableNotRunnable(canonicalPath, false, "ELOOP");
    seen.add(canonicalPath);
    const bytes = await this.read(lookupPath, readCwdContext);
    assertActive();
    if (!bytes) throw new ExecutableNotFound(lookupPath);
    const shebang = parseShebang(bytes);
    if (!shebang) throw this.notRunnable(canonicalPath, mode, true);
    const nextArgv = argv ? scriptArguments(shebang, scriptName, argv) : undefined;
    return this.admitScript(
      shebang.interpreter,
      cwd,
      assertActive,
      nextArgv,
      mode,
      depth + 1,
      seen,
      symlinks,
      shebang.interpreter,
      cwdContext,
      signal,
    );
  }

  private async lookupFile(
    lookup: ExecutableLookup,
    path: string,
    cwdContext: ExecutableCwdContext | undefined,
    assertActive: () => void,
  ) {
    try {
      return await lookup(path, cwdContext);
    } catch (error) {
      assertActive();
      const errno =
        error !== null && typeof error === "object" && "errno" in error ? error.errno : undefined;
      if (errno === 44) throw new ExecutableNotFound(path);
      if (errno === 54) throw new ExecutableNotRunnable(path, false, "ENOTDIR");
      if (errno === 2) throw new ExecutableNotRunnable(path, false, "EACCES");
      if (errno === 32) throw new ExecutableNotRunnable(path, false, "ELOOP");
      throw error;
    }
  }

  private async admitEntry(
    entry: RegisteredExecutable | ScriptExecutable | undefined,
    path: string,
    cwd: string | null,
    assertActive: () => void,
    argv: readonly string[] | undefined,
    mode: AdmissionMode,
    depth: number,
    seen: Set<string>,
    symlinks: number,
    scriptName: string,
    cwdContext?: ExecutableCwdContext,
    signal?: AbortSignal,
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
        cwdContext,
        signal,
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
    cwd: string | null,
    assertActive: () => void,
    argv: readonly string[] | undefined,
    mode: AdmissionMode,
    depth: number,
    seen: Set<string>,
    symlinks: number,
    scriptName: string,
    cwdContext?: ExecutableCwdContext,
    signal?: AbortSignal,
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
      interpreter,
      cwdContext,
      signal,
    );
    const selected = admitted.entry;
    if ("command" in selected)
      throw new ExecutableFormatError("Registered script interpreters require a Wasm module");
    const entry = Object.freeze({
      ...selected,
      adapter: executable.adapter,
      execution: scriptExecution(executable.execution, selected.execution),
      interpreter: Object.freeze({
        adapter: selected.adapter,
        execution: selected.execution,
        interpreter: selected.interpreter,
      }),
    });
    if (mode === "access") return { ...admitted, entry };
    const onLoad = combineLoadObservers(executable.onLoad, admitted.onLoad);
    try {
      assertActive();
      const pending = executable.script.prepare();
      this.attachSharedLoad(pending);
      await this.awaitSharedLoad(pending, signal);
      assertActive();
      return {
        ...admitted,
        entry,
        onLoad,
      };
    } catch (error) {
      if (signal?.aborted) throw error;
      onLoad?.({ kind: "error", error });
      throw error;
    }
  }

  private async matchesMarker(
    path: string,
    marker: Uint8Array,
    cwdContext?: ExecutableCwdContext,
  ): Promise<boolean> {
    const bytes = await this.read?.(path, cwdContext);
    return bytes?.length === marker.length && bytes.every((byte, index) => byte === marker[index]);
  }

  private notRunnable(path: string, mode: AdmissionMode, invalid = false): Error {
    if (mode === "access") return new ExecutableNotRunnable(path, false);
    return invalid
      ? new ExecutableFormatError(`invalid executable: ${path}`)
      : new ExecutableNotRunnable(path, false);
  }
}

function joinSearchCandidate(dir: string, name: string): string {
  if (dir.length === 0) return name;
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

/** A script launcher that runs the runtime's interpreter dispatch inherits its refusal. */
function scriptExecution(
  script: AdapterExecution | undefined,
  interpreter: AdapterExecution | undefined,
): AdapterExecution | undefined {
  if (script?.threads !== "interpreter" || interpreter?.threads !== "refuse") return script;
  return Object.freeze({ ...script, threads: "refuse" });
}

interface Shebang {
  readonly interpreter: string;
  readonly argument?: string;
}

function scriptArguments(shebang: Shebang, scriptName: string, argv: readonly string[]): string[] {
  const prefix = shebang.argument
    ? [shebang.interpreter, shebang.argument, scriptName]
    : [shebang.interpreter, scriptName];
  return prefix.concat(argv.slice(1));
}

function parseShebang(bytes: Uint8Array): Shebang | undefined {
  if (bytes.length < 2 || bytes[0] !== 35 || bytes[1] !== 33) return;
  const end = bytes.indexOf(10, 2);
  if (end < 0 && bytes.length - 2 > MAX_SHEBANG_BYTES) return;
  if (end >= 0 && end - 2 > MAX_SHEBANG_BYTES) return;
  const lineEnd = end < 0 ? Math.min(bytes.length, MAX_SHEBANG_BYTES) : end;
  let line: string;
  try {
    line = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(2, lineEnd));
  } catch {
    return;
  }
  const match = /^[ \t]*([^ \t]+)(?:[ \t]+([\s\S]*))?$/.exec(line.replace(/[ \t]+$/, ""));
  if (!match) return;
  const interpreter = match[1];
  if (!interpreter) return;
  return match[2] === undefined
    ? { interpreter }
    : { interpreter, argument: match[2] || undefined };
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
