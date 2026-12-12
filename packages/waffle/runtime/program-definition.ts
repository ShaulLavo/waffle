import { InterruptProfile } from "../core/interrupt-profile.js"
import type { WafflifyBinding } from "../interrupt/loader-internal.js"
import type { PreparedReceipt } from "../interrupt/prepared.js"

export type { PreparedReceipt }
import type { HostCommand } from "../proc/command.js"
import type {
  AdapterExecution,
  Executable,
  ExecutableLeaseHandle,
  RegisteredCommand,
  RegisteredExecutable,
  ScriptExecutable,
} from "../proc/registry.js"
import { ProgramLoadKind } from "../proc/types.js"

export type ProgramLoadState =
  | {
      readonly kind:
        | typeof ProgramLoadKind.REGISTERED
        | typeof ProgramLoadKind.PREPARING
        | typeof ProgramLoadKind.LOADED
    }
  | { readonly kind: typeof ProgramLoadKind.ERROR; readonly error: unknown }
export type ProgramDefinition = {
  readonly onLoad?: (state: ProgramLoadState) => void
} & (
  | {
      readonly adapter: string
      readonly command?: never
      readonly source: Uint8Array | (() => Uint8Array | Promise<Uint8Array>)
      /** The receipt `wafflify process --receipt` wrote when the build prepared these bytes. The
       * loader checks the bytes against it and compiles them without the interrupt rewrite. */
      readonly prepared?: PreparedReceipt
      readonly module?: never
      readonly cooperative?: never
      readonly script?: never
    }
  | {
      readonly adapter: string
      readonly command?: never
      readonly module: WebAssembly.Module | (() => WebAssembly.Module | Promise<WebAssembly.Module>)
      readonly cooperative: true
      readonly source?: never
      readonly prepared?: never
      readonly script?: never
    }
  | {
      readonly adapter: string
      readonly command?: never
      readonly script: { readonly interpreter: string; readonly prepare: () => Promise<void> }
      readonly source?: never
      readonly prepared?: never
      readonly module?: never
      readonly cooperative?: never
    }
  | {
      readonly command: RegisteredCommand
      readonly adapter?: never
      readonly source?: never
      readonly prepared?: never
      readonly module?: never
      readonly cooperative?: never
      readonly script?: never
    }
)

/** Validates program registrations and shares each loader, so a program compiles once. */
export function createProgramDefinitions({
  assertLive,
  adapters,
  hasPath,
  compiler,
}: {
  readonly compiler?: WafflifyBinding
  readonly assertLive: () => void
  readonly adapters: ReadonlyMap<string, AdapterExecution>
  readonly hasPath: (path: string) => boolean
}): (name: string, program: ProgramDefinition) => RegisteredExecutable | ScriptExecutable {
  // One loader per source function and receipt, so a program registered at several paths compiles
  // once, and bytes registered with a receipt never stand in for the same source without one.
  const sourceModules = new WeakMap<
    object,
    Map<PreparedReceipt | undefined, Executable["module"]>
  >()
  // The receipt is copied and frozen at definition, so the page can't change it before the load
  // checks it; one copy per receipt object keeps the loader shared across the paths that use it.
  const receipts = new WeakMap<object, PreparedReceipt>()
  const ownedReceipt = (prepared: PreparedReceipt | undefined) => {
    if (prepared === undefined) return undefined
    const known = receipts.get(prepared)
    if (known) return known
    const owned = frozenCopy(prepared)
    receipts.set(prepared, owned)
    return owned
  }
  const sourceModule = (
    source: Uint8Array | (() => Uint8Array | Promise<Uint8Array>),
    prepared: PreparedReceipt | undefined,
    onLoad: ProgramDefinition["onLoad"],
  ) => {
    const loaders = typeof source === "function" ? sourceModules.get(source) : undefined
    const shared = loaders?.get(prepared)
    if (shared) return shared
    let sourceOrModule:
      | Uint8Array<ArrayBuffer>
      | (() => Uint8Array | Promise<Uint8Array>)
      | WebAssembly.Module = source instanceof Uint8Array ? new Uint8Array(source) : source
    const module = async () => {
      assertLive()
      const ownedSource = sourceOrModule
      if (ownedSource instanceof WebAssembly.Module) return ownedSource
      onLoad?.({ kind: ProgramLoadKind.PREPARING })
      try {
        assertLive()
        // Load compiler helpers before invoking the source loader so function-loader output
        // reserves active budget and takes its private snapshot with no intervening await.
        const [
          { compileInterruptibleOwned, programStage },
          { inspectThreadSource, declareThreadModule },
        ] = await Promise.all([
          import("../interrupt/loader-internal.js"),
          import("../memory/declarations.js"),
        ])
        assertLive()
        const sourceStart = sourceTime()
        const bytes = typeof ownedSource === "function" ? await ownedSource() : ownedSource
        const sourceEnd = sourceTime()
        if (!(bytes instanceof Uint8Array))
          throw new TypeError("Program source loader must return Wasm bytes")
        if (sourceStart !== undefined && sourceEnd !== undefined)
          programStage("source", sourceStart, { bytes: bytes.byteLength }, sourceEnd)
        let threaded: ReturnType<typeof inspectThreadSource> | undefined
        const compiled = await compileInterruptibleOwned(
          bytes,
          (snapshot) => {
            threaded = inspectThreadSource(snapshot)
            return threaded ? InterruptProfile.Supervised : InterruptProfile.Ordinary
          },
          { alreadyOwned: typeof ownedSource !== "function", prepared },
          compiler,
        )
        if (threaded) declareThreadModule(compiled, threaded)
        assertLive()
        onLoad?.({ kind: "loaded" })
        sourceOrModule = compiled
        return compiled
      } catch (error) {
        onLoad?.({ kind: "error", error })
        throw error
      }
    }
    if (typeof source !== "function") return module
    const sharing = loaders ?? new Map<PreparedReceipt | undefined, Executable["module"]>()
    sharing.set(prepared, module)
    sourceModules.set(source, sharing)
    return module
  }
  const buildProgramDefinition = (
    name: string,
    program: ProgramDefinition,
  ): RegisteredExecutable | ScriptExecutable => {
    assertLive()
    if (!name || !program || (!program.command && !program.adapter))
      throw new TypeError("Program and adapter names are required")
    if (
      !name.startsWith("/") ||
      name === "/" ||
      name
        .slice(1)
        .split("/")
        .some((part) => !part || part === "." || part === "..")
    ) {
      throw new TypeError(
        "Program name must be an absolute canonical file path, for example /bin/bun; create its file with runtime.filesystem.writeFile before spawning",
      )
    }
    if (hasPath(name)) throw new Error(`Program already registered: ${name}`)
    if (program.adapter && !adapters.has(program.adapter))
      throw new Error(`Unknown adapter: ${program.adapter}`)
    const execution = program.adapter ? adapters.get(program.adapter) : undefined
    const source = program.source
    const module = program.module
    checkLoadInputs(program)
    if (program.command) {
      const command = checkedCommand(program)
      return Object.freeze({
        command: Object.freeze({
          ...command,
          ...(command.marker ? { marker: new Uint8Array(command.marker) } : {}),
          load: commandLoader(command.load, program.onLoad),
        }),
      })
    }
    if (program.script) {
      if (source !== undefined || module !== undefined || program.cooperative !== undefined)
        throw new TypeError("A script must declare only its interpreter and preparation")
      if (
        !program.script.interpreter.startsWith("/") ||
        typeof program.script.prepare !== "function"
      )
        throw new TypeError("Scripts require an absolute interpreter path and preparation function")
      return Object.freeze({
        adapter: program.adapter,
        execution,
        script: {
          interpreter: program.script.interpreter,
          prepare: sharedPreparation(program.script.prepare, program.onLoad, assertLive),
        },
        onLoad: program.onLoad,
      })
    }
    if (source !== undefined) {
      checkSource(program, source)
      return Object.freeze({
        adapter: program.adapter,
        execution,
        interruptible: true,
        module: sourceModule(source, ownedReceipt(program.prepared), program.onLoad),
      })
    }
    // Untyped runtime input: only the literal `true` grants cooperative trust.
    const cooperative: unknown = program.cooperative
    if (cooperative !== true) throw new TypeError("Compiled modules require cooperative: true")
    if (!(module instanceof WebAssembly.Module) && typeof module !== "function")
      throw new TypeError("Program module must provide a compiled WebAssembly.Module")
    return Object.freeze({ adapter: program.adapter, execution, interruptible: false, module })
  }
  const commandLoads = new WeakMap<RegisteredCommand["load"], RegisteredCommand["load"]>()
  const commandLoader = (load: RegisteredCommand["load"], onLoad: ProgramDefinition["onLoad"]) => {
    const existing = commandLoads.get(load)
    if (existing) return existing
    const shared = async (): Promise<HostCommand> => {
      assertLive()
      onLoad?.({ kind: ProgramLoadKind.PREPARING })
      try {
        const run = await load()
        if (typeof run !== "function") throw new TypeError("Command loader must return a function")
        assertLive()
        onLoad?.({ kind: "loaded" })
        return run
      } catch (error) {
        onLoad?.({ kind: "error", error })
        throw error
      }
    }
    commandLoads.set(load, shared)
    return shared
  }
  return buildProgramDefinition
}

/** Compile a leased raw Wasm file, holding the lease until its bytes are read. */
export async function compileLeasedWasm(
  lease: ExecutableLeaseHandle,
  assertLive: () => void,
  compiler?: WafflifyBinding,
): Promise<WebAssembly.Module> {
  assertLive()
  lease.retain()
  let readHeld = true
  let readStarted = false
  const releaseReadHold = () => {
    if (!readHeld) return
    readHeld = false
    lease.release()
  }
  try {
    const [
      { compileInterruptibleRevision, MAX_ACTIVE_REWRITE_BYTES },
      { inspectThreadSource, declareThreadModule },
    ] = await Promise.all([
      import("../interrupt/loader-internal.js"),
      import("../memory/declarations.js"),
    ])
    let threadDecl: ReturnType<typeof inspectThreadSource> | undefined
    const compiled = await compileInterruptibleRevision(
      `${lease.fileIdentity}\0${lease.contentVersion}`,
      lease.size,
      async () => {
        readStarted = true
        try {
          assertLive()
          return await lease.readAll(MAX_ACTIVE_REWRITE_BYTES)
        } finally {
          releaseReadHold()
        }
      },
      (bytes) => {
        threadDecl = inspectThreadSource(bytes)
        return threadDecl ? InterruptProfile.Supervised : InterruptProfile.Ordinary
      },
      { reusable: lease.reusable !== false },
      compiler,
    )
    if (threadDecl) declareThreadModule(compiled, threadDecl)
    assertLive()
    return compiled
  } finally {
    if (!readStarted) releaseReadHold()
  }
}

function sourceTime(): number | undefined {
  try {
    return performance.now()
  } catch {
    return undefined
  }
}

function sharedPreparation(
  prepare: () => Promise<void>,
  onLoad: ProgramDefinition["onLoad"],
  assertLive: () => void,
): () => Promise<void> {
  let pending: Promise<void> | undefined
  return () => {
    if (pending) return pending
    assertLive()
    onLoad?.({ kind: ProgramLoadKind.PREPARING })
    const attempt = Promise.resolve().then(prepare).then(assertLive)
    pending = attempt
    void attempt.catch((error: unknown) => {
      if (pending === attempt) pending = undefined
      onLoad?.({ kind: "error", error })
    })
    return attempt
  }
}

/** A program loads from source bytes or from a cooperative module, and only source bytes can come
 * with a prepared receipt. */
function checkLoadInputs(program: ProgramDefinition): void {
  if (program.source !== undefined && program.module !== undefined)
    throw new TypeError("A program must choose either source bytes or a cooperative module")
  if (program.prepared !== undefined && program.source === undefined)
    throw new TypeError("Only a program given as source bytes can be prepared")
}

/** Source bytes, or their loader, take interrupt admission, with an optional receipt object. */
function checkSource(program: ProgramDefinition, source: unknown): void {
  if (program.cooperative !== undefined)
    throw new TypeError("Source bytes use interrupt admission, not cooperative module trust")
  if (!(source instanceof Uint8Array) && typeof source !== "function")
    throw new TypeError("Program source must provide Wasm bytes")
  const { prepared } = program
  if (prepared !== undefined && (prepared === null || typeof prepared !== "object"))
    throw new TypeError("A prepared program's receipt must be an object")
}

/** A frozen copy of the page's receipt. Only copying happens here: the receipt's shape is still
 * checked at load, where a malformed one is `ENOEXEC`, but one that can't be copied as plain data
 * is a `TypeError` now. */
function frozenCopy(prepared: PreparedReceipt): PreparedReceipt {
  let copy: PreparedReceipt
  try {
    copy = structuredClone(prepared)
  } catch (error) {
    throw new TypeError("A prepared program's receipt must be plain data", { cause: error })
  }
  return deepFreeze(copy)
}

/** Freeze a cloned receipt. Each value is frozen before its children, and frozen values are
 * skipped, so a receipt that refers back to itself ends instead of recursing forever. */
function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const child of Object.values(value)) deepFreeze(child)
  return value
}

function checkedCommand(program: ProgramDefinition): RegisteredCommand {
  if (
    program.adapter !== undefined ||
    program.source !== undefined ||
    program.module !== undefined ||
    program.script !== undefined ||
    program.cooperative !== undefined
  )
    throw new TypeError("A command must declare only its command definition")
  if (program.command?.signals !== undefined && program.command.signals !== "delegated")
    throw new TypeError("Unknown command signal policy")
  if (!program.command || typeof program.command.load !== "function")
    throw new TypeError("Command loader is required")
  return program.command
}
