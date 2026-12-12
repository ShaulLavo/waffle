import { EACCES, ELOOP, ENOENT, ENOTDIR, ESTALE } from "../core/control/errno.js"
import { ErrnoName } from "../core/control/errno-name.ts"
import { defaultLauncherAbiSummary } from "../core/wasi/preview1-abi-summary.js"
import { threadModuleDeclaration } from "../memory/declarations.js"
import type { ExecutableCwdContext } from "../vfs/types.js"
import type { HostAcquiredExecutableLease, HostExecutableProbe } from "../vfs/worker/protocol.js"
import type { ExecutableBindingStore } from "./bindings.js"
import type { HostCommand, HostCommandDefinition } from "./command.js"
import { ExecutableFormatError } from "./start-failure.js"
import {
  CommandPrograms,
  ProcessErrno,
  ProcessError,
  ProgramLoadKind,
  type ProcessContext,
  type ProcessHandle,
} from "./types.js"
import { objectFreeze } from "./intrinsics.ts"

/** Where a registered program runs: in a guest Worker or in the host page. */
export const ExecutionKind = objectFreeze({ GUEST: "guest", HOST: "host" })
export type ExecutionKind = (typeof ExecutionKind)[keyof typeof ExecutionKind]

/** Page-owned registration, captured with the program, never decoded from guest metadata. */
export interface AdapterExecution {
  readonly kind: ExecutionKind
  readonly launch: (context: ProcessContext) => ProcessHandle | Promise<ProcessHandle>
  /**
   * Threaded images: `refuse` for a launcher with no thread worker route, `interpreter` for a
   * script launcher that runs the runtime's own dispatch to its interpreter's adapter.
   */
  readonly threads?: "refuse" | "interpreter"
}

/** Admission uses the same fields for an access probe and a pinned lease. */
type ExecutableTarget = Omit<
  HostExecutableProbe,
  "metadataVersion" | "entryVersion" | "verifiedDigest"
>

/** Page-side refcounted handle to a VFS kernel executable revision lease. */
export interface ExecutableLeaseHandle extends ExecutableTarget {
  retain(): void
  readAll(maxBytes: number): Promise<Uint8Array<ArrayBuffer>>
  release(): void
}

/** Single-owner idempotent transfer wrapper preventing lease leaks across stage refusals. */
export class ExecutableLeaseHolder {
  private lease: ExecutableLeaseHandle | undefined

  constructor(lease?: ExecutableLeaseHandle) {
    this.lease = lease
  }

  peek(): ExecutableLeaseHandle | undefined {
    return this.lease
  }

  take(): ExecutableLeaseHandle | undefined {
    const held = this.lease
    this.lease = undefined
    return held
  }

  release(): void {
    const held = this.lease
    if (!held) return
    this.lease = undefined
    held.release()
  }
}

/** Build a refcounted page-side `ExecutableLeaseHandle` backed by host lease read/release callbacks. */
export function createExecutableLeaseHandle(
  acquired: HostAcquiredExecutableLease,
  readLease: (leaseId: number, maxBytes: number) => Promise<Uint8Array<ArrayBuffer>>,
  releaseLease: (leaseId: number) => Promise<void>,
): ExecutableLeaseHandle {
  let refs = 1
  let released = false
  return {
    path: acquired.path,
    ...(acquired.hostMount ? { hostMount: true } : {}),
    fileIdentity: acquired.fileIdentity,
    contentVersion: acquired.contentVersion,
    size: acquired.size,
    ...(acquired.reusable === false ? { reusable: false } : {}),
    prefix: acquired.prefix,
    retain() {
      if (released) throw new Error("Cannot retain a released executable lease")
      refs++
    },
    readAll(maxBytes: number) {
      if (released) return Promise.reject(new Error("Cannot read a released executable lease"))
      return readLease(acquired.leaseId, maxBytes)
    },
    release() {
      if (released) return
      refs--
      if (refs > 0) return
      released = true
      void releaseLease(acquired.leaseId).catch(() => {})
    },
  }
}

export interface VfsExecutableProvider {
  acquireLease(
    path: string,
    cwdContext?: ExecutableCwdContext,
    signal?: AbortSignal,
  ): Promise<ExecutableLeaseHandle | undefined>
  probe(path: string, cwdContext?: ExecutableCwdContext): Promise<HostExecutableProbe | undefined>
  readonly bindings: ExecutableBindingStore<RegisteredExecutable | ScriptExecutable>
  compileRawWasm(lease: ExecutableLeaseHandle): Promise<WebAssembly.Module>
  readonly rawWasmAdapter: string
  readonly rawWasmExecution: AdapterExecution
}

const MAX_SHEBANG_DEPTH = 4
const MAX_SHEBANG_BYTES = 256
const MAX_BINDING_FENCE_RETRIES = 8
const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d] as const

/** The WASI errno values a filesystem error carries to the registry. */
const VFS_ERRNO = { EACCES, ELOOP, ENOENT, ENOTDIR, ESTALE } as const

/** Whether `error` says an executable's revision changed while it was read. */
function isStaleRevision(error: unknown): boolean {
  if (error === null || typeof error !== "object" || !("errno" in error)) return false
  return error.errno === VFS_ERRNO.ESTALE
}

/** The registered interpreter that admission selected for a script, carried to its launch. */
export interface AdmittedInterpreter {
  readonly adapter: string
  /** Unset for a standalone registry's named adapter; only built-in dispatch requires it. */
  readonly execution?: AdapterExecution
  /** Set when the interpreter is itself a registered script. */
  readonly interpreter?: AdmittedInterpreter
}

export interface Executable {
  /** The loader compiles asynchronously (normally in a compiler worker). Never instantiate here. */
  module: WebAssembly.Module | (() => WebAssembly.Module | Promise<WebAssembly.Module>)
  /** Opaque guest adapter key, interpreted by the host's worker launcher, not the registry. */
  adapter: string
  readonly execution?: AdapterExecution
  /** True only when admission injected interruption imports. Trusted cooperative modules omit it. */
  readonly interruptible?: boolean
  /** Script admission only: the interpreter registration whose module this entry runs. */
  readonly interpreter?: AdmittedInterpreter
}

export interface ScriptExecutable {
  readonly adapter: string
  readonly execution?: AdapterExecution
  readonly script: { readonly interpreter: string; readonly prepare: () => Promise<void> }
  readonly onLoad?: (
    state:
      | { kind: typeof ProgramLoadKind.PREPARING }
      | { kind: typeof ProgramLoadKind.LOADED }
      | { kind: typeof ProgramLoadKind.ERROR; error: unknown },
  ) => void
}

export interface RegisteredCommand extends HostCommandDefinition {
  readonly owner?: object
  readonly admission?: AbortSignal
  readonly marker?: Uint8Array
  /** A package hold released only after the callback and its admitted I/O physically settle. */
  readonly retain?: () => () => void
}

export interface CommandExecutable {
  readonly command: RegisteredCommand
  readonly adapter?: never
  readonly module?: never
}

type RegisteredModule = Readonly<Executable> & { readonly interruptible: boolean }
export type RegisteredExecutable = RegisteredModule | CommandExecutable

type AdmittedTarget =
  | {
      readonly kind: "registered"
      readonly entry: RegisteredExecutable
      readonly lease?: ExecutableLeaseHandle
      readonly argv?: readonly string[]
      readonly onLoad?: ScriptExecutable["onLoad"]
      readonly rawVfsWasm?: boolean
    }
  | {
      readonly kind: "raw-wasm"
      readonly path: string
      readonly lease?: ExecutableLeaseHandle
      readonly adapter: string
      readonly execution: AdapterExecution
      readonly argv?: readonly string[]
    }

export interface ResolvedModule {
  readonly kind: "module"
  readonly module: WebAssembly.Module
  readonly adapter: string
  readonly execution?: AdapterExecution
  readonly interruptible: boolean
  readonly interpreter?: AdmittedInterpreter
  readonly argv?: readonly string[]
  readonly lease?: ExecutableLeaseHandle
  readonly rawVfsWasm?: boolean
}

export interface ResolvedCommand {
  readonly kind: "command"
  readonly run: HostCommand
  readonly definition: RegisteredCommand
  readonly argv?: readonly string[]
  readonly lease?: ExecutableLeaseHandle
  readonly module?: never
  readonly adapter?: never
  readonly interruptible?: never
}

export type ResolvedExecutable = ResolvedModule | ResolvedCommand

export class ExecutableNotFound extends Error {
  readonly code = ErrnoName.ENOENT
  constructor(name: string) {
    super(`executable not found: ${name}`)
    this.name = "ExecutableNotFound"
  }
}

function notRunnableMessage(
  name: string,
  directory: boolean,
  code: ExecutableNotRunnable["code"],
): string {
  if (code === ErrnoName.ENOTDIR) return `not a directory in executable path: ${name}`
  if (code === ErrnoName.ELOOP) return `too many interpreter levels: ${name}`
  return directory
    ? `cannot execute directory: ${name}`
    : `file is not a runnable executable: ${name}`
}

/** Why an executable exists but cannot run. */
type NotRunnableCode = typeof ErrnoName.EACCES | typeof ErrnoName.ENOTDIR | typeof ErrnoName.ELOOP

export class ExecutableNotRunnable extends Error {
  constructor(
    name: string,
    directory: boolean,
    readonly code: NotRunnableCode = ErrnoName.EACCES,
  ) {
    super(notRunnableMessage(name, directory, code))
    this.name = "ExecutableNotRunnable"
  }
}

type AdmissionPolicy = "execute" | CommandPrograms

export interface ExecutableResolveOptions {
  readonly refuseHosted?: boolean
  readonly signal?: AbortSignal
}

interface AsyncWaiter<T> {
  resolve(value: T): void
  reject(error: unknown): void
}

interface SharedAsyncLoad<T> {
  settled: boolean
  value?: T
  hasError: boolean
  error?: unknown
  readonly waiters: Set<AsyncWaiter<T>>
}

interface AdmitContext {
  readonly cwd: string | null
  readonly assertActive: () => void
  readonly lookupOnly: boolean
  readonly policy: AdmissionPolicy
  readonly refuseHosted: boolean
  readonly cwdContext: ExecutableCwdContext | undefined
  readonly signal: AbortSignal | undefined
  readonly trackPendingVfs?: (pending: Promise<unknown>) => void
}

function validateResolvedModulePrecommit(name: string, resolved: ResolvedModule): void {
  if (resolved.rawVfsWasm) {
    const summary = defaultLauncherAbiSummary(resolved.module)
    if (!summary || !summary.valid) {
      throw new ExecutableFormatError(
        `${name}: ${summary?.reason ?? "missing static Preview 1 ABI summary"}`,
      )
    }
  }
  if (resolved.execution?.threads === "refuse" && threadModuleDeclaration(resolved.module)) {
    throw new ExecutableFormatError(
      `${name} is a threaded Preview 1 program; the default launcher cannot start threads`,
    )
  }
}

export class ExecutableRegistry {
  /** Standalone opaque-name table for non-VFS embeddings (`adapter/node.ts`). Unused in VFS mode. */
  private readonly entries = new Map<string, RegisteredExecutable | ScriptExecutable>()
  private readonly modules = new WeakMap<Executable["module"], Promise<WebAssembly.Module>>()
  private readonly sharedLoads = new WeakMap<Promise<unknown>, SharedAsyncLoad<unknown>>()
  private readonly commands = new WeakMap<RegisteredCommand["load"], Promise<HostCommand>>()

  constructor(private readonly vfs?: VfsExecutableProvider) {}

  register(name: string, executable: Executable | ScriptExecutable | CommandExecutable): void {
    if ("command" in executable) {
      if (!name || typeof executable.command.load !== "function")
        throw new TypeError("executable name and command loader are required")
      this.entries.set(name, Object.freeze({ command: executable.command }))
      return
    }
    if (!name || !executable.adapter)
      throw new TypeError("executable and adapter names are required")
    if ("script" in executable) {
      this.entries.set(name, Object.freeze({ ...executable }))
      return
    }
    this.entries.set(
      name,
      Object.freeze({ ...executable, interruptible: executable.interruptible ?? false }),
    )
  }

  unregister(name: string): boolean {
    return this.entries.delete(name)
  }

  has(name: string): boolean {
    return this.vfs ? this.vfs.bindings.hasPath(name) : this.entries.has(name)
  }

  /** True when the registry can evaluate `checkSync` without an async VFS round trip. */
  get isSynchronous(): boolean {
    return this.vfs === undefined
  }

  /** Synchronous admission check for standalone opaque-name registries without an async VFS. */
  checkSync(name: string, commandPrograms?: CommandPrograms): void {
    if (this.vfs) {
      throw new ProcessError(
        ProcessErrno.NOTSUP,
        "synchronous executable check requires a non-VFS registry",
      )
    }
    const policy = commandPrograms ?? "execute"
    const seen = new Set<string>()
    let target = name
    for (let depth = 0; ; depth++) {
      if (!target) throw new ExecutableNotFound(target)
      const entry = this.entries.get(target)
      if (policy === CommandPrograms.BYTE_BACKED || policy === CommandPrograms.GUEST) {
        this.admitGuestBound(entry, target, undefined, undefined, policy)
        return
      }
      if (!entry) throw new ExecutableNotFound(target)
      if ("script" in entry) {
        if (seen.has(target) || depth >= MAX_SHEBANG_DEPTH) {
          throw new ExecutableNotRunnable(target, false, ErrnoName.ELOOP)
        }
        seen.add(target)
        target = entry.script.interpreter
        continue
      }
      if ("command" in entry) {
        if (depth > 0) {
          throw new ExecutableFormatError(
            `${name} interpreter ${target} is a host command; scripts require a Wasm interpreter`,
          )
        }
        this.checkCommand(entry.command)
      }
      return
    }
  }

  /**
   * Validate live metadata, permissions, `noexec`, bindings, and scripts without loading or
   * compiling any module and without retaining a VFS lease.
   */
  async check(
    name: string,
    cwd: string | null = "/",
    assertActive: () => void = () => {},
    commandPrograms?: CommandPrograms,
    cwdContext?: ExecutableCwdContext,
    signal?: AbortSignal,
    trackPendingVfs?: (pending: Promise<unknown>) => void,
  ): Promise<void> {
    const target = await this.admit(name, undefined, undefined, {
      cwd,
      assertActive,
      lookupOnly: true,
      policy: commandPrograms ?? "execute",
      refuseHosted: false,
      cwdContext,
      signal,
      trackPendingVfs,
    })
    target.lease?.release()
  }

  /**
   * Owning execution admission: acquires a VFS lease, compiles/loads the image, runs static
   * precommit ABI & thread checks, and returns a `ResolvedExecutable` whose `lease` is owned by
   * the caller (and released on any error thrown before return).
   */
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
    const resolved = await this.admitAndLoad(
      name,
      cwd,
      assertActive,
      argv,
      commandPrograms,
      searchPath,
      cwdContext,
      options,
    )
    const holder = new ExecutableLeaseHolder(resolved.lease)
    try {
      if (resolved.kind === "module") {
        validateResolvedModulePrecommit(name, resolved)
      }
      const lease = holder.take()
      return lease ? { ...resolved, lease } : resolved
    } finally {
      holder.release()
    }
  }

  /**
   * Non-owning preload (`programs.preload()`): loads and compiles through the shared module cache,
   * always releasing any acquired VFS lease before returning.
   */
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
    const resolved = await this.admitAndLoad(
      name,
      cwd,
      assertActive,
      argv,
      commandPrograms,
      searchPath,
      cwdContext,
      options,
    )
    resolved.lease?.release()
    if (resolved.kind === "command") {
      return {
        kind: "command",
        run: resolved.run,
        definition: resolved.definition,
        ...(resolved.argv ? { argv: resolved.argv } : {}),
      }
    }
    return {
      kind: "module",
      module: resolved.module,
      adapter: resolved.adapter,
      ...(resolved.execution ? { execution: resolved.execution } : {}),
      interruptible: resolved.interruptible,
      ...(resolved.interpreter ? { interpreter: resolved.interpreter } : {}),
      ...(resolved.argv ? { argv: resolved.argv } : {}),
      ...(resolved.rawVfsWasm ? { rawVfsWasm: true } : {}),
    }
  }

  /**
   * Admit and load `name`, looking it up and capturing it once more if the attempt fails
   * `ESTALE`: a revision that changed while it was read, as a host directory mount reports, or a
   * walk whose inode kept vanishing. A second `ESTALE` fails the spawn, and an aborted spawn is
   * not retried.
   */
  private async admitAndLoad(
    name: string,
    cwd: string | null,
    assertActive: () => void,
    argv: readonly string[] | undefined,
    commandPrograms: CommandPrograms | undefined,
    searchPath: string | undefined,
    cwdContext: ExecutableCwdContext | undefined,
    options: ExecutableResolveOptions | undefined,
  ): Promise<ResolvedExecutable> {
    const attempt = () =>
      this.admitAndLoadOnce(
        name,
        cwd,
        assertActive,
        argv,
        commandPrograms,
        searchPath,
        cwdContext,
        options,
      )
    try {
      return await attempt()
    } catch (error) {
      if (options?.signal?.aborted || !isStaleRevision(error)) throw error
      assertActive()
      return attempt()
    }
  }

  private async admitAndLoadOnce(
    name: string,
    cwd: string | null,
    assertActive: () => void,
    argv: readonly string[] | undefined,
    commandPrograms: CommandPrograms | undefined,
    searchPath: string | undefined,
    cwdContext: ExecutableCwdContext | undefined,
    options: ExecutableResolveOptions | undefined,
  ): Promise<ResolvedExecutable> {
    const signal = options?.signal
    const target = await this.admit(name, argv, searchPath, {
      cwd,
      assertActive,
      lookupOnly: false,
      policy: commandPrograms ?? "execute",
      refuseHosted: options?.refuseHosted === true,
      cwdContext,
      signal,
    })
    const holder = new ExecutableLeaseHolder(target.lease)
    try {
      assertActive()
      if (target.kind === "raw-wasm") {
        return await this.loadRawWasm(target, holder, assertActive, signal)
      }
      const entry = target.entry
      if ("command" in entry) {
        if (options?.refuseHosted) {
          throw new ExecutableFormatError(`${name} is a hosted command; unsupported in fork exec`)
        }
        return await this.resolveCommand(entry, target.argv, holder, assertActive, signal)
      }
      if (options?.refuseHosted && entry.execution?.kind === ExecutionKind.HOST) {
        throw new ExecutableFormatError(`${name} is a hosted adapter; unsupported in fork exec`)
      }
      const module = await this.loadRegisteredModule(entry.module, target.onLoad, signal)
      assertActive()
      const lease = holder.take()
      return {
        kind: "module",
        module,
        adapter: entry.adapter,
        ...(entry.execution ? { execution: entry.execution } : {}),
        interruptible: entry.interruptible,
        ...(entry.interpreter ? { interpreter: entry.interpreter } : {}),
        ...(target.argv ? { argv: target.argv } : {}),
        ...(target.rawVfsWasm ? { rawVfsWasm: true } : {}),
        ...(lease ? { lease } : {}),
      }
    } finally {
      holder.release()
    }
  }

  private async loadRawWasm(
    target: Extract<AdmittedTarget, { readonly kind: "raw-wasm" }>,
    holder: ExecutableLeaseHolder,
    assertActive: () => void,
    signal: AbortSignal | undefined,
  ): Promise<ResolvedModule> {
    const lease = holder.peek()
    if (!this.vfs || !lease) {
      throw new ExecutableFormatError(`Raw Wasm executable missing VFS lease: ${target.path}`)
    }
    const pending = this.vfs.compileRawWasm(lease)
    this.attachSharedLoad(pending)
    let module: WebAssembly.Module
    try {
      module = await this.awaitSharedLoad(pending, signal)
    } catch (error) {
      if (signal?.aborted) throw error
      if (error instanceof WebAssembly.CompileError) {
        throw new ExecutableFormatError(error.message, { cause: error })
      }
      throw error
    }
    assertActive()
    const owned = holder.take()
    return {
      kind: "module",
      module,
      adapter: target.adapter,
      execution: target.execution,
      interruptible: true,
      rawVfsWasm: true,
      ...(target.argv ? { argv: target.argv } : {}),
      ...(owned ? { lease: owned } : {}),
    }
  }

  private async loadRegisteredModule(
    source: Executable["module"],
    onLoad: ScriptExecutable["onLoad"],
    signal: AbortSignal | undefined,
  ): Promise<WebAssembly.Module> {
    const pending = this.getOrStartModuleLoad(source)
    let module: WebAssembly.Module
    try {
      module = await this.awaitSharedLoad(pending, signal)
    } catch (error) {
      if (signal?.aborted) throw error
      if (this.modules.get(source) === pending) this.modules.delete(source)
      onLoad?.({ kind: ProgramLoadKind.ERROR, error })
      if (error instanceof WebAssembly.CompileError) {
        throw new ExecutableFormatError(error.message, { cause: error })
      }
      throw error
    }
    onLoad?.({ kind: ProgramLoadKind.LOADED })
    return module
  }

  private getOrStartModuleLoad(source: Executable["module"]): Promise<WebAssembly.Module> {
    const existing = this.modules.get(source)
    if (existing) return existing
    let complete!: (module: WebAssembly.Module | PromiseLike<WebAssembly.Module>) => void
    let reject!: (error: unknown) => void
    const pending = new Promise<WebAssembly.Module>((yes, no) => {
      complete = yes
      reject = no
    })
    this.attachSharedLoad(pending, () => {
      if (this.modules.get(source) === pending) this.modules.delete(source)
    })
    this.modules.set(source, pending)
    try {
      const loaded = typeof source === "function" ? source() : source
      complete(
        Promise.resolve(loaded).then((module) => {
          if (!(module instanceof WebAssembly.Module))
            throw new TypeError("executable loader did not return a compiled WebAssembly.Module")
          return module
        }),
      )
    } catch (error) {
      reject(error)
    }
    return pending
  }

  private attachSharedLoad<T>(pending: Promise<T>, onReject?: () => void): SharedAsyncLoad<T> {
    const existing = this.sharedLoads.get(pending)
    if (existing) return existing as SharedAsyncLoad<T>
    const load: SharedAsyncLoad<T> = { settled: false, hasError: false, waiters: new Set() }
    this.sharedLoads.set(pending, load as SharedAsyncLoad<unknown>)
    pending.then(
      (value) => {
        load.settled = true
        load.value = value
        const waiters = Array.from(load.waiters)
        load.waiters.clear()
        for (const waiter of waiters) waiter.resolve(value)
      },
      (error: unknown) => {
        load.settled = true
        load.hasError = true
        load.error = error
        onReject?.()
        const waiters = Array.from(load.waiters)
        load.waiters.clear()
        for (const waiter of waiters) waiter.reject(error)
      },
    )
    return load
  }

  private awaitSharedLoad<T>(pending: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    if (!signal) return pending
    if (signal.aborted) return Promise.reject(signal.reason)
    const load = this.sharedLoads.get(pending) as SharedAsyncLoad<T> | undefined
    if (!load) return awaitAbortable(pending, signal)
    if (load.settled) {
      return load.hasError ? Promise.reject(load.error) : Promise.resolve(load.value as T)
    }
    const deferred = Promise.withResolvers<T>()
    const onAbort = () => {
      load.waiters.delete(waiter)
      deferred.reject(signal.reason)
    }
    const waiter: AsyncWaiter<T> = {
      resolve: (value) => {
        signal.removeEventListener("abort", onAbort)
        deferred.resolve(value)
      },
      reject: (error) => {
        signal.removeEventListener("abort", onAbort)
        deferred.reject(error)
      },
    }
    load.waiters.add(waiter)
    signal.addEventListener("abort", onAbort, { once: true })
    return deferred.promise
  }

  private async resolveCommand(
    entry: CommandExecutable,
    argv: readonly string[] | undefined,
    holder: ExecutableLeaseHolder,
    assertActive: () => void,
    signal: AbortSignal | undefined,
  ): Promise<ResolvedCommand> {
    const definition = entry.command
    this.checkCommand(definition)
    let pending = this.commands.get(definition.load)
    if (!pending) {
      const result = Promise.withResolvers<HostCommand>()
      pending = result.promise
      this.attachSharedLoad(pending, () => {
        if (this.commands.get(definition.load) === pending) this.commands.delete(definition.load)
      })
      this.commands.set(definition.load, pending)
      try {
        result.resolve(definition.load())
      } catch (error) {
        result.reject(error)
      }
    }
    try {
      const run = await this.awaitSharedLoad(pending, signal)
      if (typeof run !== "function") throw new TypeError("Command loader must return a function")
      assertActive()
      this.checkCommand(definition)
      const lease = holder.take()
      return {
        kind: "command",
        run,
        definition,
        ...(argv ? { argv } : {}),
        ...(lease ? { lease } : {}),
      }
    } catch (error) {
      if (!signal?.aborted && this.commands.get(definition.load) === pending) {
        this.commands.delete(definition.load)
      }
      throw error
    }
  }

  private checkCommand(definition: RegisteredCommand): void {
    if (definition.admission?.aborted) throw new Error("Program was uninstalled")
  }

  private async admit(
    name: string,
    argv: readonly string[] | undefined,
    searchPath: string | undefined,
    ctx: AdmitContext,
  ): Promise<AdmittedTarget> {
    if (searchPath !== undefined && name && !name.includes("/")) {
      return this.admitFromSearchPath(name, searchPath, argv, ctx)
    }
    return this.admitTarget(name, argv, 0, new Set(), name, ctx)
  }

  private async admitFromSearchPath(
    name: string,
    searchPath: string,
    argv: readonly string[] | undefined,
    ctx: AdmitContext,
  ): Promise<AdmittedTarget> {
    const dirs = searchPath.split(":")
    let denied: ExecutableNotRunnable | undefined
    for (let index = 0; index < dirs.length; index++) {
      const dir = dirs[index]!
      if (ctx.cwdContext === undefined && ctx.cwd === null && !dir.startsWith("/")) continue
      const candidate = joinSearchCandidate(dir, name)
      const outcome = await this.trySearchCandidate(candidate, argv, ctx)
      if (outcome.kind === "admitted") return outcome.value
      if (outcome.kind === "denied") denied ??= outcome.error
    }
    if (denied) throw denied
    throw new ExecutableNotFound(name)
  }

  private async trySearchCandidate(
    candidate: string,
    argv: readonly string[] | undefined,
    ctx: AdmitContext,
  ): Promise<
    | { readonly kind: "admitted"; readonly value: AdmittedTarget }
    | { readonly kind: "denied"; readonly error: ExecutableNotRunnable }
    | { readonly kind: "missing" }
  > {
    try {
      const value = await this.admitTarget(candidate, argv, 0, new Set(), candidate, ctx)
      return { kind: "admitted", value }
    } catch (error) {
      ctx.assertActive()
      if (error instanceof ExecutableNotFound) return { kind: "missing" }
      if (error instanceof ExecutableNotRunnable && error.code === ErrnoName.ENOTDIR) {
        return { kind: "missing" }
      }
      if (error instanceof ExecutableNotRunnable && error.code === ErrnoName.EACCES) {
        return { kind: "denied", error }
      }
      throw error
    }
  }

  private async admitTarget(
    name: string,
    argv: readonly string[] | undefined,
    depth: number,
    seen: Set<string>,
    scriptName: string,
    ctx: AdmitContext,
  ): Promise<AdmittedTarget> {
    ctx.assertActive()
    if (ctx.signal?.aborted) throw ctx.signal.reason
    if (!name) throw new ExecutableNotFound(name)
    const isAbsolute = name.startsWith("/")
    if (!isAbsolute && ctx.cwdContext === undefined && ctx.cwd === null) {
      throw new ExecutableNotFound(name)
    }
    if (!this.vfs) {
      return this.admitBoundEntry(
        this.entries.get(name),
        name,
        name,
        undefined,
        argv,
        depth,
        seen,
        scriptName,
        ctx,
      )
    }
    const activeCwdContext = isAbsolute ? undefined : ctx.cwdContext
    const lookupPath = isAbsolute || activeCwdContext !== undefined ? name : `${ctx.cwd}/${name}`
    return this.admitFromVfs(
      this.vfs,
      lookupPath,
      activeCwdContext,
      argv,
      depth,
      seen,
      scriptName,
      ctx,
    )
  }

  private async attemptAcquireStableVfsTarget(
    vfs: VfsExecutableProvider,
    lookupPath: string,
    activeCwdContext: ExecutableCwdContext | undefined,
    ctx: AdmitContext,
  ): Promise<
    | {
        readonly kind: "stable"
        readonly probe: ExecutableTarget
        readonly bound: RegisteredExecutable | ScriptExecutable | undefined
        readonly holder: ExecutableLeaseHolder
      }
    | { readonly kind: "retry"; readonly wait: Promise<void> | undefined }
  > {
    const epochBefore = vfs.bindings.rebindEpoch
    const acquired = await this.acquireOrProbeVfs(vfs, lookupPath, activeCwdContext, ctx)
    const holder = new ExecutableLeaseHolder(acquired?.lease)
    let keep = false
    try {
      ctx.assertActive()
      if (!acquired) throw new ExecutableNotFound(lookupPath)
      const { probe } = acquired
      if (vfs.bindings.isSnapshotUnstable(probe.fileIdentity, probe.path, epochBefore)) {
        return {
          kind: "retry",
          wait: vfs.bindings.awaitPendingFence(probe.fileIdentity, probe.path),
        }
      }
      // Capture the bound definition in the same synchronous turn as the stability check so a
      // rebind settling before the caller resumes cannot delete the selected revision key.
      const bound = vfs.bindings.lookup(probe.fileIdentity, probe.contentVersion)
      // A hard link can reach a direct registration by revision. A covering mount instead
      // hides the registered revision and leaves only the path reservation visible.
      if (
        probe.hostMount &&
        (bound ||
          vfs.bindings.hasPath(probe.path) ||
          (lookupPath.startsWith("/") && vfs.bindings.hasPath(lookupPath)))
      ) {
        throw new ExecutableNotRunnable(probe.path, false, ErrnoName.EACCES)
      }
      keep = true
      return { kind: "stable", probe, bound, holder }
    } finally {
      if (!keep) holder.release()
    }
  }

  private async acquireStableVfsTarget(
    vfs: VfsExecutableProvider,
    lookupPath: string,
    activeCwdContext: ExecutableCwdContext | undefined,
    ctx: AdmitContext,
  ): Promise<{
    readonly probe: ExecutableTarget
    readonly bound: RegisteredExecutable | ScriptExecutable | undefined
    readonly holder: ExecutableLeaseHolder
  }> {
    for (let attempt = 0; attempt < MAX_BINDING_FENCE_RETRIES; attempt++) {
      const result = await this.attemptAcquireStableVfsTarget(
        vfs,
        lookupPath,
        activeCwdContext,
        ctx,
      )
      if (result.kind === "stable") return result
      if (result.wait) await awaitAbortable(result.wait, ctx.signal)
      ctx.assertActive()
    }
    throw new ProcessError(
      ProcessErrno.AGAIN,
      `executable binding publication did not stabilize: ${lookupPath}`,
    )
  }

  private async admitFromVfs(
    vfs: VfsExecutableProvider,
    lookupPath: string,
    activeCwdContext: ExecutableCwdContext | undefined,
    argv: readonly string[] | undefined,
    depth: number,
    seen: Set<string>,
    scriptName: string,
    ctx: AdmitContext,
  ): Promise<AdmittedTarget> {
    const { probe, bound, holder } = await this.acquireStableVfsTarget(
      vfs,
      lookupPath,
      activeCwdContext,
      ctx,
    )
    try {
      if (bound) {
        return await this.admitBoundEntry(
          bound,
          probe.path,
          probe.fileIdentity,
          holder,
          argv,
          depth,
          seen,
          scriptName,
          ctx,
        )
      }
      return await this.admitUnboundVfs(vfs, probe, holder, argv, depth, seen, scriptName, ctx)
    } finally {
      holder.release()
    }
  }

  private async acquireOrProbeVfs(
    vfs: VfsExecutableProvider,
    lookupPath: string,
    cwdContext: ExecutableCwdContext | undefined,
    ctx: AdmitContext,
  ): Promise<
    { readonly probe: ExecutableTarget; readonly lease?: ExecutableLeaseHandle } | undefined
  > {
    try {
      if (ctx.lookupOnly) {
        const probePromise = vfs.probe(lookupPath, cwdContext)
        ctx.trackPendingVfs?.(probePromise)
        const probe = await awaitAbortable(probePromise, ctx.signal)
        return probe ? { probe } : undefined
      }
      const lease = await awaitAbortable(
        vfs.acquireLease(lookupPath, cwdContext, ctx.signal),
        ctx.signal,
        (abandoned) => abandoned?.release(),
      )
      if (!lease) return undefined
      return { lease, probe: lease }
    } catch (error) {
      if (ctx.signal?.aborted) throw error
      ctx.assertActive()
      const errno =
        error !== null && typeof error === "object" && "errno" in error ? error.errno : undefined
      if (errno === VFS_ERRNO.ENOENT) throw new ExecutableNotFound(lookupPath)
      if (errno === VFS_ERRNO.ENOTDIR)
        throw new ExecutableNotRunnable(lookupPath, false, ErrnoName.ENOTDIR)
      if (errno === VFS_ERRNO.EACCES) {
        const message = error instanceof Error ? error.message : ""
        throw new ExecutableNotRunnable(lookupPath, /directory/i.test(message), ErrnoName.EACCES)
      }
      if (errno === VFS_ERRNO.ELOOP)
        throw new ExecutableNotRunnable(lookupPath, false, ErrnoName.ELOOP)
      throw error
    }
  }

  private async admitUnboundVfs(
    vfs: VfsExecutableProvider,
    probe: ExecutableTarget,
    holder: ExecutableLeaseHolder,
    argv: readonly string[] | undefined,
    depth: number,
    seen: Set<string>,
    scriptName: string,
    ctx: AdmitContext,
  ): Promise<AdmittedTarget> {
    if (isWasmMagic(probe.prefix)) {
      const lease = holder.take()
      return {
        kind: "raw-wasm",
        path: probe.path,
        adapter: vfs.rawWasmAdapter,
        execution: vfs.rawWasmExecution,
        ...(argv ? { argv } : {}),
        ...(lease ? { lease } : {}),
      }
    }
    if (ctx.policy === CommandPrograms.BYTE_BACKED || ctx.policy === CommandPrograms.GUEST) {
      throw new ExecutableNotRunnable(probe.path, false, ErrnoName.EACCES)
    }
    if (isShebangPrefix(probe.prefix)) {
      if (seen.has(probe.fileIdentity) || depth >= MAX_SHEBANG_DEPTH) {
        throw new ExecutableNotRunnable(probe.path, false, ErrnoName.ELOOP)
      }
      seen.add(probe.fileIdentity)
      const shebang = parseShebang(probe.prefix)
      if (!shebang) throw new ExecutableFormatError(`invalid executable: ${probe.path}`)
      holder.release()
      const nextArgv = argv ? scriptArguments(shebang, scriptName, argv) : undefined
      return this.admitTarget(
        shebang.interpreter,
        nextArgv,
        depth + 1,
        seen,
        shebang.interpreter,
        ctx,
      )
    }
    throw new ExecutableFormatError(`invalid executable: ${probe.path}`)
  }

  private async admitBoundEntry(
    entry: RegisteredExecutable | ScriptExecutable | undefined,
    path: string,
    cycleKey: string,
    holder: ExecutableLeaseHolder | undefined,
    argv: readonly string[] | undefined,
    depth: number,
    seen: Set<string>,
    scriptName: string,
    ctx: AdmitContext,
  ): Promise<AdmittedTarget> {
    if (ctx.policy === CommandPrograms.BYTE_BACKED || ctx.policy === CommandPrograms.GUEST) {
      return this.admitGuestBound(entry, path, holder, argv, ctx.policy)
    }
    if (!entry) throw new ExecutableNotFound(path)
    if ("script" in entry) {
      if (ctx.refuseHosted && entry.execution?.kind === ExecutionKind.HOST) {
        throw new ExecutableFormatError(`${path} is a hosted script; unsupported in fork exec`)
      }
      holder?.release()
      return this.admitRegisteredScript(entry, path, cycleKey, argv, depth, seen, scriptName, ctx)
    }
    if ("command" in entry) {
      if (ctx.refuseHosted) {
        throw new ExecutableFormatError(`${path} is a hosted command; unsupported in fork exec`)
      }
      this.checkCommand(entry.command)
      const lease = holder?.take()
      return {
        kind: "registered",
        entry,
        ...(argv ? { argv } : {}),
        ...(lease ? { lease } : {}),
      }
    }
    if (ctx.refuseHosted && entry.execution?.kind === ExecutionKind.HOST) {
      throw new ExecutableFormatError(`${path} is a hosted adapter; unsupported in fork exec`)
    }
    const lease = holder?.take()
    return {
      kind: "registered",
      entry,
      ...(argv ? { argv } : {}),
      ...(lease ? { lease } : {}),
    }
  }

  private admitGuestBound(
    entry: RegisteredExecutable | ScriptExecutable | undefined,
    path: string,
    holder: ExecutableLeaseHolder | undefined,
    argv: readonly string[] | undefined,
    programs: CommandPrograms,
  ): AdmittedTarget {
    if (
      !entry ||
      "script" in entry ||
      "command" in entry ||
      (programs === CommandPrograms.BYTE_BACKED && !entry.interruptible) ||
      entry.execution?.kind !== ExecutionKind.GUEST
    ) {
      throw new ExecutableNotRunnable(path, false, ErrnoName.EACCES)
    }
    const lease = holder?.take()
    return {
      kind: "registered",
      entry,
      ...(argv ? { argv } : {}),
      ...(lease ? { lease } : {}),
    }
  }

  private async admitRegisteredScript(
    executable: ScriptExecutable,
    path: string,
    cycleKey: string,
    argv: readonly string[] | undefined,
    depth: number,
    seen: Set<string>,
    scriptName: string,
    ctx: AdmitContext,
  ): Promise<AdmittedTarget> {
    if (seen.has(cycleKey) || depth >= MAX_SHEBANG_DEPTH) {
      throw new ExecutableNotRunnable(path, false, ErrnoName.ELOOP)
    }
    seen.add(cycleKey)
    const interpreter = executable.script.interpreter
    const next = argv ? [interpreter, scriptName].concat(argv.slice(1)) : undefined
    const admitted = await this.admitTarget(interpreter, next, depth + 1, seen, interpreter, ctx)
    const holder = new ExecutableLeaseHolder(admitted.lease)
    try {
      const wrapped = this.wrapScriptInterpreter(executable, admitted)
      if (ctx.lookupOnly) {
        return wrapped
      }
      const onLoad = combineLoadObservers(
        executable.onLoad,
        admitted.kind === "registered" ? admitted.onLoad : undefined,
      )
      try {
        ctx.assertActive()
        const pending = executable.script.prepare()
        this.attachSharedLoad(pending)
        await this.awaitSharedLoad(pending, ctx.signal)
        ctx.assertActive()
        const lease = holder.take()
        return {
          ...wrapped,
          ...(onLoad ? { onLoad } : {}),
          ...(lease ? { lease } : {}),
        }
      } catch (error) {
        if (ctx.signal?.aborted) throw error
        onLoad?.({ kind: ProgramLoadKind.ERROR, error })
        throw error
      }
    } finally {
      holder.release()
    }
  }

  private wrapScriptInterpreter(
    executable: ScriptExecutable,
    admitted: AdmittedTarget,
  ): Extract<AdmittedTarget, { readonly kind: "registered" }> {
    if (admitted.kind === "registered") {
      const selected = admitted.entry
      if ("command" in selected) {
        throw new ExecutableFormatError("Registered script interpreters require a Wasm module")
      }
      const entry: RegisteredModule = Object.freeze({
        ...selected,
        adapter: executable.adapter,
        execution: scriptExecution(executable.execution, selected.execution),
        interpreter: Object.freeze({
          adapter: selected.adapter,
          execution: selected.execution,
          interpreter: selected.interpreter,
        }),
      })
      return {
        kind: "registered",
        entry,
        ...(admitted.argv ? { argv: admitted.argv } : {}),
        ...(admitted.onLoad ? { onLoad: admitted.onLoad } : {}),
      }
    }
    const lease = admitted.lease
    const vfs = this.vfs!
    const entry: RegisteredModule = Object.freeze({
      module: () => {
        if (!lease) throw new ExecutableFormatError("Script interpreter missing VFS lease")
        return vfs.compileRawWasm(lease)
      },
      interruptible: true,
      adapter: executable.adapter,
      execution: scriptExecution(executable.execution, admitted.execution),
      interpreter: Object.freeze({
        adapter: admitted.adapter,
        execution: admitted.execution,
      }),
    })
    return {
      kind: "registered",
      entry,
      rawVfsWasm: true,
      ...(admitted.argv ? { argv: admitted.argv } : {}),
    }
  }
}

function isWasmMagic(prefix: Uint8Array): boolean {
  if (prefix.byteLength < WASM_MAGIC.length) return false
  for (let i = 0; i < WASM_MAGIC.length; i++) {
    if (prefix[i] !== WASM_MAGIC[i]) return false
  }
  return true
}

function isShebangPrefix(prefix: Uint8Array): boolean {
  return prefix.byteLength >= 2 && prefix[0] === 0x23 && prefix[1] === 0x21
}

function awaitAbortable<T>(
  pending: Promise<T>,
  signal: AbortSignal | undefined,
  onAbandoned?: (value: T) => void,
): Promise<T> {
  if (!signal) return pending
  if (signal.aborted) {
    if (onAbandoned) {
      void pending.then(
        (value) => onAbandoned(value),
        () => {},
      )
    }
    return Promise.reject(signal.reason)
  }
  const deferred = Promise.withResolvers<T>()
  let settled = false
  const onAbort = () => {
    settled = true
    deferred.reject(signal.reason)
  }
  signal.addEventListener("abort", onAbort, { once: true })
  pending.then(
    (value) => {
      signal.removeEventListener("abort", onAbort)
      if (settled) {
        onAbandoned?.(value)
        return
      }
      settled = true
      deferred.resolve(value)
    },
    (error) => {
      signal.removeEventListener("abort", onAbort)
      if (settled) return
      settled = true
      deferred.reject(error)
    },
  )
  return deferred.promise
}

function joinSearchCandidate(dir: string, name: string): string {
  if (dir.length === 0) return name
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`
}

/** A script launcher that runs the runtime's interpreter dispatch inherits its refusal. */
function scriptExecution(
  script: AdapterExecution | undefined,
  interpreter: AdapterExecution | undefined,
): AdapterExecution | undefined {
  if (script?.threads !== "interpreter" || interpreter?.threads !== "refuse") return script
  return Object.freeze({ ...script, threads: "refuse" })
}

interface Shebang {
  readonly interpreter: string
  readonly argument?: string
}

function scriptArguments(shebang: Shebang, scriptName: string, argv: readonly string[]): string[] {
  const prefix = shebang.argument
    ? [shebang.interpreter, shebang.argument, scriptName]
    : [shebang.interpreter, scriptName]
  return prefix.concat(argv.slice(1))
}

function parseShebang(bytes: Uint8Array): Shebang | undefined {
  if (!isShebangPrefix(bytes)) return undefined
  const end = bytes.indexOf(0x0a, 2)
  const payload = bytes.subarray(2, end < 0 ? bytes.byteLength : end)
  if (payload.byteLength > MAX_SHEBANG_BYTES) return undefined
  if (payload.includes(0)) return undefined
  let line: string
  try {
    line = new TextDecoder("utf-8", { fatal: true }).decode(payload)
  } catch {
    return undefined
  }
  const match = /^[ \t]*([^ \t]+)(?:[ \t]+([\s\S]*))?$/.exec(line.replace(/[ \t]+$/, ""))
  if (!match) return undefined
  const interpreter = match[1]
  if (!interpreter) return undefined
  return match[2] === undefined ? { interpreter } : { interpreter, argument: match[2] || undefined }
}

function combineLoadObservers(
  first: ScriptExecutable["onLoad"],
  second: ScriptExecutable["onLoad"],
): ScriptExecutable["onLoad"] {
  if (!first) return second
  if (!second) return first
  return (state) => {
    try {
      second(state)
    } finally {
      first(state)
    }
  }
}
