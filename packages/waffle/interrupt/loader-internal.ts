import {
  WASM_FATAL_IMPORT,
  WasmImportModule,
  WasmJsKind,
  WasmWaitImport,
} from "../memory/wasm-format.js"
import { recordDefaultLauncherAbi } from "../core/preview1-abi.js"
import { declareModuleMemory } from "../memory/declarations.js"
import { ExecutableFormatError } from "../proc/start-failure.js"
import { admittedModuleDiagnostics, recordAdmittedModuleDiagnostics } from "./diagnostics.js"
import { InterruptProfile, type InterruptRewriteProfile } from "../core/interrupt-profile.js"
import { rewriteInterruptsOwned } from "./rewriter-internal.js"
import type { WafflifyPage, pageWafflify } from "./wafflify.js"
import { shiftedFunctions } from "./functions.js"
import { ContinuationAbi } from "./continuation-abi.js"
import { parsePreparedReceipt, type PreparedReceipt } from "./prepared.js"
import {
  cacheStorageAdmittedStore,
  ADMITTED_STORE_LIMITS,
  INTERRUPT_INTERVAL,
  INTERRUPT_POLICY,
  programStage,
  programTime,
  sha256Hex,
  storeError,
  type AdmittedEntry,
  type AdmittedModuleStore,
} from "./admitted-store.js"

export { admittedModuleDiagnostics }

export interface InterruptCompileOptions {
  /** Opt-in: append an ephemeral CSPRNG subsection-0 module name and record admission facts. */
  readonly symbolDiagnostics?: boolean
}

export interface InterruptModuleCacheOptions extends InterruptCompileOptions {
  /** Opt in to Wafflify with an isolated cache until the persistent store changes revision. */
  readonly wafflify?: WafflifyPage
}

/** A VFS revision's compile options. */
export interface RevisionCompileOptions extends InterruptCompileOptions {
  /**
   * `false` when the revision key does not prove the bytes (`ContentRoot.reusable`). Such a
   * compile still joins one already in flight for the same key, but its result is never indexed
   * under the key, so a later capture reads its bytes again. Absent means `true`.
   *
   * Joining is an accepted exposure: a same-size rewrite within one timestamp tick keeps the
   * key, so a capture made while the first compile still reads shares that read and runs the
   * bytes it read. Native exec has the same race against an in-place rebuild.
   */
  readonly reusable?: boolean
}

/** The owned compile's options. `prepared` is the program's receipt, as its definition gave it:
 * the bytes were processed at build time and compile without the rewrite. */
export interface OwnedCompileOptions extends InterruptCompileOptions {
  readonly alreadyOwned?: boolean
  readonly prepared?: unknown
}

// This module is intentionally omitted from package.json exports. Runtime code is the only
// caller of the owned entry point; public imports go through loader.ts and copy their input.
const compileOwned = Symbol("compile owned runtime source")
let nameEncoder: TextEncoder | undefined

interface CacheLimits {
  readonly maxRetainedBytes: number
  readonly maxIdleMs: number
  readonly maxActiveEntries: number
  readonly maxActiveBytes: number
  readonly maxRevisionIndexEntries: number
}

export const MAX_ACTIVE_REWRITE_BYTES = ADMITTED_STORE_LIMITS.maxTotalBytes

const cacheLimits: CacheLimits = {
  maxRetainedBytes: ADMITTED_STORE_LIMITS.maxTotalBytes,
  maxIdleMs: 5 * 60 * 1000,
  maxActiveEntries: ADMITTED_STORE_LIMITS.maxEntries,
  maxActiveBytes: MAX_ACTIVE_REWRITE_BYTES,
  maxRevisionIndexEntries: 64,
}

interface ActiveReservation {
  readonly chargedBytes: () => number
  adjust(actualBytes: number): void
  handoff(): ActiveReservation
  release(): void
}

interface ActiveCompilation {
  readonly promise: Promise<WebAssembly.Module>
  readonly sourceBytes: number
}

interface RetainedModule {
  readonly module: WebAssembly.Module
  readonly sourceBytes: number
  lastUsed: number
}

/** Process-independent producers and bounded completed retention.
 * Instances get fresh countdown globals and imports.
 * Registries retain resolved modules separately for their lifetime. Persistence holds bytes only.
 */
export class InterruptModuleCache {
  private readonly active = new Map<string, ActiveCompilation>()
  private readonly activeByRevision = new Map<string, Promise<WebAssembly.Module>>()
  private readonly completed = new Map<string, RetainedModule>()
  private readonly revisionIndex = new Map<string, string>()
  private readonly revisionsByHash = new Map<string, Set<string>>()
  private activeEntries = 0
  private activeBytes = 0
  private retainedBytes = 0
  private readonly limits: CacheLimits
  private readonly symbolDiagnostics: boolean
  private readonly wafflify?: WafflifyPage
  private processWasm?: ReturnType<typeof pageWafflify>
  constructor(
    private readonly capacity = 16,
    private readonly store: AdmittedModuleStore | null = null,
    limits: Partial<CacheLimits> = {},
    options: InterruptModuleCacheOptions = {},
  ) {
    if (!Number.isSafeInteger(capacity) || capacity < 1)
      throw new RangeError("interrupt module cache capacity must be a positive integer")
    this.limits = {
      ...cacheLimits,
      maxRevisionIndexEntries: Math.max(capacity * 4, 64),
      ...limits,
    }
    for (const value of Object.values(this.limits))
      if (!Number.isSafeInteger(value) || value < 1)
        throw new RangeError("interrupt module cache limits must be positive integers")
    this.symbolDiagnostics = Boolean(options.symbolDiagnostics)
    this.wafflify = options.wafflify
  }

  get revisionIndexSize(): number {
    return this.revisionIndex.size
  }

  async compile(
    source: Uint8Array,
    profile: InterruptRewriteProfile = InterruptProfile.Ordinary,
    options?: InterruptCompileOptions & { readonly prepared?: PreparedReceipt },
  ): Promise<WebAssembly.Module> {
    return this[compileOwned](source, profile, {
      symbolDiagnostics: options?.symbolDiagnostics,
      prepared: options?.prepared,
    })
  }

  async [compileOwned](
    source: Uint8Array,
    profileOrResolver:
      | InterruptRewriteProfile
      | ((owned: Uint8Array<ArrayBuffer>) => InterruptRewriteProfile),
    options?: OwnedCompileOptions,
  ): Promise<WebAssembly.Module> {
    const start = programTime()
    const reservation = this.reserveActive(source.byteLength, start)
    try {
      // Parse before reading bytes: a malformed or stale receipt fails without compiling.
      const prepared =
        options?.prepared === undefined ? undefined : parsePreparedReceipt(options.prepared)
      const snapshot =
        options?.alreadyOwned === true
          ? (source as Uint8Array<ArrayBuffer>)
          : new Uint8Array(source)
      const profile =
        typeof profileOrResolver === "function" ? profileOrResolver(snapshot) : profileOrResolver
      const diagnostics = options?.symbolDiagnostics ?? this.symbolDiagnostics
      const { module } = await this.compileWithReservation(
        snapshot,
        profile,
        diagnostics,
        reservation,
        start,
        prepared,
      )
      return module
    } finally {
      reservation.release()
    }
  }

  /**
   * O(1) warm revision lookup + deduplicated pre-read-budgeted cold compilation for VFS executables.
   * Shares the single `activeEntries`/`activeBytes` ceiling and LRU eviction lifecycle with
   * registered source compilation. Concurrent compiles of one key share one read and one
   * reservation; a non-reusable revision (`options.reusable === false`) is never served from or
   * linked into the revision index, so each later capture is read and reaches the content-hash cache.
   */
  async compileRevision(
    revisionKey: string,
    sourceBytes: number,
    readOwned: () => Promise<Uint8Array<ArrayBuffer>>,
    resolveProfile: (
      bytes: Uint8Array<ArrayBuffer>,
    ) => InterruptRewriteProfile | Promise<InterruptRewriteProfile>,
    options?: RevisionCompileOptions,
  ): Promise<WebAssembly.Module> {
    const diagnostics = options?.symbolDiagnostics ?? this.symbolDiagnostics
    const reusable = options?.reusable !== false
    const start = programTime()
    this.trim(programTime())
    const fullRevKey = diagnostics ? `diag:${revisionKey}` : revisionKey
    const hit = reusable ? this.lookupRevisionHit(fullRevKey) : undefined
    if (hit) {
      this.observe("hit", start)
      return hit
    }
    const pending = this.activeByRevision.get(fullRevKey)
    if (pending) {
      this.observe("join", start)
      return pending
    }
    const reservation = this.reserveActive(sourceBytes, start)
    const producer = Promise.resolve().then(async () => {
      try {
        const result = await this.readAndCompile(
          readOwned,
          resolveProfile,
          diagnostics,
          reservation,
          start,
        )
        if (reusable && this.completed.has(result.hashKey)) {
          this.linkRevisionIndex(fullRevKey, result.hashKey)
        }
        return result.module
      } finally {
        this.activeByRevision.delete(fullRevKey)
        reservation.release()
      }
    })
    this.activeByRevision.set(fullRevKey, producer)
    return producer
  }

  /** Read a revision's bytes under `reservation` and compile them through the content-hash cache. */
  private async readAndCompile(
    readOwned: () => Promise<Uint8Array<ArrayBuffer>>,
    resolveProfile: (
      bytes: Uint8Array<ArrayBuffer>,
    ) => InterruptRewriteProfile | Promise<InterruptRewriteProfile>,
    diagnostics: boolean,
    reservation: ActiveReservation,
    start: number | undefined,
  ): Promise<{ readonly module: WebAssembly.Module; readonly hashKey: string }> {
    const bytes = await readOwned()
    reservation.adjust(bytes.byteLength)
    const profile = await resolveProfile(bytes)
    return this.compileWithReservation(bytes, profile, diagnostics, reservation, start)
  }

  private lookupRevisionHit(fullRevKey: string): WebAssembly.Module | undefined {
    const hashKey = this.revisionIndex.get(fullRevKey)
    if (!hashKey) return undefined
    const entry = this.completed.get(hashKey)
    if (!entry) {
      this.unlinkRevisionKey(fullRevKey, hashKey)
      return undefined
    }
    entry.lastUsed = programTime() ?? entry.lastUsed
    this.completed.delete(hashKey)
    this.completed.set(hashKey, entry)
    this.revisionIndex.delete(fullRevKey)
    this.revisionIndex.set(fullRevKey, hashKey)
    return entry.module
  }

  private linkRevisionIndex(fullRevKey: string, hashKey: string): void {
    const prevHash = this.revisionIndex.get(fullRevKey)
    if (prevHash !== undefined) {
      this.unlinkRevisionKey(fullRevKey, prevHash)
    }
    while (this.revisionIndex.size >= this.limits.maxRevisionIndexEntries) {
      const oldest = this.revisionIndex.entries().next().value as [string, string] | undefined
      if (!oldest) break
      this.unlinkRevisionKey(oldest[0], oldest[1])
    }
    this.revisionIndex.set(fullRevKey, hashKey)
    let revSet = this.revisionsByHash.get(hashKey)
    if (!revSet) {
      revSet = new Set()
      this.revisionsByHash.set(hashKey, revSet)
    }
    revSet.add(fullRevKey)
  }

  private unlinkRevisionKey(fullRevKey: string, hashKey: string): void {
    this.revisionIndex.delete(fullRevKey)
    const revSet = this.revisionsByHash.get(hashKey)
    if (!revSet) return
    revSet.delete(fullRevKey)
    if (revSet.size === 0) this.revisionsByHash.delete(hashKey)
  }

  private pruneRevisionsForHash(hashKey: string): void {
    const revSet = this.revisionsByHash.get(hashKey)
    if (!revSet) return
    for (const fullRevKey of revSet) this.revisionIndex.delete(fullRevKey)
    this.revisionsByHash.delete(hashKey)
  }

  private reserveActive(bytes: number, start: number | undefined): ActiveReservation {
    this.checkSourceSize(bytes)
    if (
      this.activeEntries >= this.limits.maxActiveEntries ||
      bytes > this.limits.maxActiveBytes - this.activeBytes
    ) {
      this.observe("refused", start)
      throw new RangeError(
        "interrupt module cache active load budget exceeded; retry after settlement",
      )
    }
    let charged = bytes
    let released = false
    this.activeEntries += 1
    this.activeBytes += charged
    const makeHandle = (): ActiveReservation => ({
      chargedBytes: () => charged,
      adjust: (actualBytes: number) => {
        if (released) return
        this.checkSourceSize(actualBytes)
        const delta = actualBytes - charged
        if (delta > 0 && delta > this.limits.maxActiveBytes - this.activeBytes) {
          throw new RangeError(
            "interrupt module cache active load budget exceeded; retry after settlement",
          )
        }
        this.activeBytes += delta
        charged = actualBytes
      },
      handoff: () => {
        if (released) {
          throw new Error("cannot hand off a released active budget reservation")
        }
        released = true
        let transferredReleased = false
        return {
          chargedBytes: () => charged,
          adjust: () => {},
          handoff: () => {
            throw new Error("active budget reservation was already handed off")
          },
          release: () => {
            if (transferredReleased) return
            transferredReleased = true
            this.activeEntries -= 1
            this.activeBytes -= charged
          },
        }
      },
      release: () => {
        if (released) return
        released = true
        this.activeEntries -= 1
        this.activeBytes -= charged
      },
    })
    return makeHandle()
  }

  private async compileWithReservation(
    bytes: Uint8Array<ArrayBuffer>,
    profile: InterruptRewriteProfile,
    diagnostics: boolean,
    reservation: ActiveReservation,
    start: number | undefined,
    prepared?: PreparedReceipt,
  ): Promise<{ readonly module: WebAssembly.Module; readonly hashKey: string }> {
    const digestStart = programTime()
    const hash = await sha256Hex(bytes)
    programStage("digest", digestStart, { bytes: bytes.length })
    // A receipt is checked before the cache, so no receipt reaches a module it doesn't describe.
    if (prepared) checkPrepared(prepared, hash, bytes, profile)
    const kind = prepared ? preparedKind(prepared) : profile
    const key = diagnostics ? `${kind}:diag:${hash}` : `${kind}:${hash}`
    this.trim(programTime())
    const pending = this.active.get(key)
    if (pending) {
      reservation.release()
      this.observe("join", start)
      return { module: await pending.promise, hashKey: key }
    }
    const completed = this.completed.get(key)
    if (completed) {
      reservation.release()
      completed.lastUsed = programTime() ?? completed.lastUsed
      this.completed.delete(key)
      this.completed.set(key, completed)
      this.observe("hit", start)
      return { module: completed.module, hashKey: key }
    }
    // Hand the single pre-read/pre-copy reservation directly to the digest producer.
    const producerReservation = reservation.handoff()
    const producer = Promise.resolve().then(() =>
      this.produce(key, hash, bytes, profile, diagnostics, producerReservation, prepared),
    )
    this.active.set(key, { promise: producer, sourceBytes: bytes.byteLength })
    this.observe("producer", start)
    return { module: await producer, hashKey: key }
  }

  private checkSourceSize(bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new RangeError("interrupt module source size must be a non-negative integer")
    }
    if (bytes > this.limits.maxActiveBytes)
      throw new RangeError("interrupt module source exceeds the active byte budget")
  }

  private async produce(
    key: string,
    hash: string,
    bytes: Uint8Array<ArrayBuffer>,
    profile: InterruptRewriteProfile,
    diagnostics: boolean,
    reservation: ActiveReservation,
    prepared: PreparedReceipt | undefined,
  ): Promise<WebAssembly.Module> {
    try {
      const module = prepared
        ? await loadPrepared(hash, bytes, profile, diagnostics, prepared)
        : await this.load(hash, bytes, profile, diagnostics)
      this.retain(key, module, bytes.byteLength)
      return module
    } finally {
      // Only this producer owns settlement. Joined callers never clean up a later retry.
      this.active.delete(key)
      reservation.release()
      this.observe("settled", programTime())
    }
  }

  private retain(key: string, module: WebAssembly.Module, sourceBytes: number): void {
    const now = programTime()
    this.trim(now)
    if (now === undefined || sourceBytes > this.limits.maxRetainedBytes) return
    this.completed.set(key, { module, sourceBytes, lastUsed: now })
    this.retainedBytes += sourceBytes
    this.trim(now)
  }

  private trim(now: number | undefined): void {
    for (const [key, entry] of this.completed) {
      if (
        now !== undefined &&
        now - entry.lastUsed < this.limits.maxIdleMs &&
        this.completed.size <= this.capacity &&
        this.retainedBytes <= this.limits.maxRetainedBytes
      )
        break
      this.completed.delete(key)
      this.pruneRevisionsForHash(key)
      this.retainedBytes -= entry.sourceBytes
    }
  }

  private observe(result: string, start: number | undefined): void {
    programStage("cache", start, {
      result,
      activeEntries: this.activeEntries,
      activeSourceBytes: this.activeBytes,
      retainedEntries: this.completed.size,
      retainedSourceBytes: this.retainedBytes,
    })
  }

  private async load(
    hash: string,
    bytes: Uint8Array<ArrayBuffer>,
    profile: InterruptRewriteProfile,
    diagnostics: boolean,
  ): Promise<WebAssembly.Module> {
    try {
      if (this.wafflify) {
        const { pageWafflify } = await import("./wafflify.js")
        this.processWasm ??= pageWafflify(this.wafflify)
        const result = await this.processWasm(bytes, profile)
        const { receipt } = result
        if (receipt.source.sha256 !== hash || receipt.source.bytes !== bytes.length)
          throw new ExecutableFormatError("Wafflify receipt does not match the source")
        const digest = await sha256Hex(result.bytes)
        checkPrepared(receipt, digest, result.bytes, profile)
        return await loadPrepared(digest, result.bytes, profile, diagnostics, receipt)
      }
      const reused = await this.reuse(hash, profile, diagnostics)
      if (reused) return reused
      const admitStart = programTime()
      const admitted = rewriteInterruptsOwned(bytes, {
        profile,
        interval: INTERRUPT_INTERVAL,
        policy: INTERRUPT_POLICY,
      })
      programStage("admit", admitStart, { bytes: bytes.length })
      const nonce = diagnostics ? randomModuleNonce() : undefined
      const compileInput = nonce ? appendModuleNameSection(admitted, nonce) : admitted
      const compileStart = programTime()
      const module = await WebAssembly.compile(compileInput)
      declareModuleMemory(module, admitted)
      recordDefaultLauncherAbi(module, bytes, false)
      programStage("compile", compileStart, { bytes: compileInput.length })
      if (nonce) {
        const admittedSha256 = await sha256Hex(admitted)
        recordRewriteDiagnostics(module, hash, admittedSha256, admitted, profile, nonce)
      }
      void this.persist(hash, admitted, profile)
      return module
    } catch (error) {
      if (error instanceof WebAssembly.CompileError)
        throw new ExecutableFormatError(error.message, { cause: error })
      throw error
    }
  }

  private async evict(hash: string, profile: InterruptRewriteProfile): Promise<void> {
    const start = programTime()
    try {
      await this.store?.evict(hash, profile)
    } catch (error) {
      storeError("evict", start, error)
    }
  }

  private async persist(
    hash: string,
    admitted: Uint8Array<ArrayBuffer>,
    profile: InterruptRewriteProfile,
  ): Promise<void> {
    if (!this.store) return
    const start = programTime()
    try {
      await this.store.put(hash, admitted, profile)
    } catch (error) {
      storeError("put", start, error, admitted.length)
    }
  }

  private async reuse(
    hash: string,
    profile: InterruptRewriteProfile,
    diagnostics: boolean,
  ): Promise<WebAssembly.Module | undefined> {
    if (!this.store) return undefined
    const start = programTime()
    try {
      const entry = await this.store.open(hash, profile)
      programStage("store-open", start, { bytes: 0, result: entry ? "hit" : "miss" })
      if (!entry) return undefined
      const module = await reuseEntry(entry, hash, profile, diagnostics)
      if (!module) void this.evict(hash, profile)
      return module
    } catch (error) {
      storeError("reuse", start, error)
      return undefined
    }
  }
}

function encodeU32(value: number): number[] {
  const bytes: number[] = []
  let remaining = value
  do {
    const byte = remaining % 128
    remaining = Math.floor(remaining / 128)
    bytes.push(byte | (remaining ? 128 : 0))
  } while (remaining)
  return bytes
}

function randomModuleNonce(): string {
  const bytes = new Uint8Array(12)
  crypto.getRandomValues(bytes)
  let hex = ""
  for (let i = 0; i < bytes.length; i++) hex += bytes[i]!.toString(16).padStart(2, "0")
  return `w_${hex}`
}

function appendModuleNameSection(wasm: Uint8Array, moduleName: string): Uint8Array<ArrayBuffer> {
  nameEncoder ??= new TextEncoder()
  const encoded = nameEncoder.encode(moduleName)
  const sub0Payload = encodeU32(encoded.length).concat(Array.from(encoded))
  const sub0 = [0].concat(encodeU32(sub0Payload.length), sub0Payload)
  const customPayload = [4, 0x6e, 0x61, 0x6d, 0x65].concat(sub0)
  const customSection = [0].concat(encodeU32(customPayload.length), customPayload)
  const output = new Uint8Array(wasm.byteLength + customSection.length)
  output.set(wasm, 0)
  output.set(customSection, wasm.byteLength)
  return output
}

function readU32At(wasm: Uint8Array, start: number): { value: number; next: number } | undefined {
  let value = 0
  let shift = 0
  for (let i = 0; i < 5; i++) {
    const byte = wasm[start + i]
    if (byte === undefined || (i === 4 && byte > 15)) return undefined
    value += (byte & 0x7f) * 2 ** shift
    if ((byte & 0x80) === 0) return { value, next: start + i + 1 }
    shift += 7
  }
  return undefined
}

function readDefinedFunctionCount(wasm: Uint8Array): number {
  let pos = 8
  while (pos < wasm.length) {
    const id = wasm[pos++]
    const size = readU32At(wasm, pos)
    if (id === undefined || !size || size.next + size.value > wasm.length) return -1
    if (id === 3) {
      const count = readU32At(wasm, size.next)
      return count ? count.value : -1
    }
    pos = size.next + size.value
  }
  return 0
}

function hasRequiredImports(module: WebAssembly.Module, profile: InterruptRewriteProfile): boolean {
  const imports = WebAssembly.Module.imports(module)
  const has = (importName: string) =>
    imports.some(
      (entry) =>
        entry.module === WasmImportModule.RuntimeProc &&
        entry.name === importName &&
        entry.kind === "function",
    )
  if (!has(WASM_FATAL_IMPORT)) return false
  const wait32 = has(WasmWaitImport.Wait32)
  const wait64 = has(WasmWaitImport.Wait64)
  return profile === InterruptProfile.Supervised ? wait32 && wait64 : !wait32 && !wait64
}

/** Diagnostics of a module the rewriter produced: its definitions moved past the added imports,
 * then the wrappers it appends. */
function recordRewriteDiagnostics(
  module: WebAssembly.Module,
  sourceSha256: string,
  admittedSha256: string,
  admitted: Uint8Array,
  profile: InterruptRewriteProfile,
  nonce: string,
): boolean {
  const addedImports = profile === InterruptProfile.Supervised ? 3 : 1
  const trailingWrappers = profile === InterruptProfile.Supervised ? 2 : 0
  const importedFunctions = WebAssembly.Module.imports(module).filter(
    (entry) => entry.kind === "function",
  ).length
  const originalImports = importedFunctions - addedImports
  const admittedDefinitions = readDefinedFunctionCount(admitted)
  const originalDefinitions = admittedDefinitions - trailingWrappers
  if (originalImports < 0 || admittedDefinitions < 0 || originalDefinitions < 0) return false
  recordAdmittedModuleDiagnostics(module, {
    sourceSha256,
    admittedSha256,
    profile,
    functions: shiftedFunctions(originalImports, originalDefinitions, addedImports),
    nonce,
  })
  return true
}

/** The bytes and their profile must be the ones the receipt describes. */
function checkPrepared(
  receipt: PreparedReceipt,
  hash: string,
  bytes: Uint8Array<ArrayBuffer>,
  profile: InterruptRewriteProfile,
): void {
  if (receipt.output.bytes !== bytes.byteLength || receipt.output.sha256 !== hash)
    throw new ExecutableFormatError("Prepared program bytes do not match their receipt")
  if (receipt.profile !== profile)
    throw new ExecutableFormatError(
      `Prepared program receipt names the ${receipt.profile} profile, but its bytes are ${profile}`,
    )
}

/** Starts every prepared module's cache kind, so it never equals a rewrite profile's. */
const PREPARED_KIND_PREFIX = "prepared:"
/** The fork part of the cache kind of a receipt that names no fork profile. */
const PREPARED_NO_FORK = "none"

/** Cache identity of a prepared module beyond its bytes: the receipt's claims checked only at
 * compile (the fork profile) or recorded on the module (the source, which with the revision fixes
 * the function map). */
function preparedKind(receipt: PreparedReceipt): string {
  const fork = receipt.fork ?? PREPARED_NO_FORK
  return `${PREPARED_KIND_PREFIX}${receipt.profile}:${fork}:${receipt.source.sha256}`
}

/** Compiles bytes the build already processed, after `checkPrepared`. Only the rewrite and the
 * cross-reload store are skipped: the fork profile is checked against the module, and every fact
 * the rewrite path records is recorded. Any mismatch is ENOEXEC. */
async function loadPrepared(
  hash: string,
  bytes: Uint8Array<ArrayBuffer>,
  profile: InterruptRewriteProfile,
  diagnostics: boolean,
  receipt: PreparedReceipt,
): Promise<WebAssembly.Module> {
  const nonce = diagnostics ? randomModuleNonce() : undefined
  const compileInput = nonce ? appendModuleNameSection(bytes, nonce) : bytes
  const compileStart = programTime()
  let module: WebAssembly.Module
  try {
    module = await WebAssembly.compile(compileInput)
  } catch (error) {
    if (error instanceof WebAssembly.CompileError)
      throw new ExecutableFormatError(error.message, { cause: error })
    throw error
  }
  programStage("compile", compileStart, { bytes: compileInput.length, source: "prepared" })
  if (!hasRequiredImports(module, profile))
    throw new ExecutableFormatError(
      `Prepared program lacks the interrupt imports of the ${profile} profile`,
    )
  const forked = WebAssembly.Module.exports(module).some(
    (entry) =>
      entry.name === ContinuationAbi.exports.abi_global && entry.kind === WasmJsKind.Global,
  )
  if (forked !== (receipt.fork === ContinuationAbi.fork_profile))
    throw new ExecutableFormatError("Prepared program's fork profile does not match its receipt")
  declareModuleMemory(module, bytes)
  recordDefaultLauncherAbi(module, bytes, true)
  if (nonce)
    recordAdmittedModuleDiagnostics(module, {
      sourceSha256: receipt.source.sha256,
      admittedSha256: hash,
      profile,
      functions: receipt.functions,
      nonce,
    })
  return module
}

async function reuseEntry(
  entry: AdmittedEntry,
  sourceSha256: string,
  profile: InterruptRewriteProfile,
  diagnostics: boolean,
): Promise<WebAssembly.Module | undefined> {
  const start = programTime()
  try {
    if (diagnostics) return await compileDiagnosticEntry(entry, sourceSha256, start, profile)
    return await compileEntry(entry, start, profile)
  } catch (error) {
    storeError("verify", start, error)
    programStage("store-verify", start, { bytes: 0, result: "rejected" })
    return undefined
  }
}

async function compileDiagnosticEntry(
  entry: AdmittedEntry,
  sourceSha256: string,
  start: number | undefined,
  profile: InterruptRewriteProfile,
): Promise<WebAssembly.Module | undefined> {
  const bytes = new Uint8Array(await entry.response.arrayBuffer())
  const actualDigest = await sha256Hex(bytes)
  if (actualDigest !== entry.admittedSha256) {
    programStage("store-verify", start, { bytes: bytes.byteLength, result: "rejected" })
    return undefined
  }
  const nonce = randomModuleNonce()
  const named = appendModuleNameSection(bytes, nonce)
  const compileStart = programTime()
  const module = await WebAssembly.compile(named)
  programStage("compile", compileStart, { bytes: named.byteLength, source: "store" })
  const ok =
    hasRequiredImports(module, profile) &&
    recordRewriteDiagnostics(module, sourceSha256, actualDigest, bytes, profile, nonce)
  if (ok) {
    declareModuleMemory(module, bytes)
    recordDefaultLauncherAbi(module, bytes, true)
  }
  programStage("store-verify", start, {
    bytes: bytes.byteLength,
    result: ok ? "hit" : "rejected",
  })
  return ok ? module : undefined
}

async function compileStored(response: Response): Promise<WebAssembly.Module> {
  const start = programTime()
  try {
    return await WebAssembly.compileStreaming(response)
  } finally {
    programStage("compile", start, {
      bytes: Number(response.headers.get("content-length")),
      source: "store",
    })
  }
}

async function compileEntry(
  entry: AdmittedEntry,
  start: number | undefined,
  profile: InterruptRewriteProfile,
): Promise<WebAssembly.Module | undefined> {
  const copy = entry.response.clone()
  const results = await Promise.allSettled([
    compileStored(entry.response),
    copy.arrayBuffer().then(async (body) => {
      const bytes = new Uint8Array(body)
      return { bytes, digest: await sha256Hex(bytes) }
    }),
  ])
  const compiled = results[0],
    digest = results[1]
  if (compiled.status === "rejected") storeError("compile-stored", start, compiled.reason)
  if (digest.status === "rejected") storeError("verify", start, digest.reason)
  const module = verified(compiled, digest, entry.admittedSha256, profile)
  if (module && digest.status === "fulfilled") {
    declareModuleMemory(module, digest.value.bytes)
    recordDefaultLauncherAbi(module, digest.value.bytes, true)
  }
  programStage("store-verify", start, {
    bytes: Number(copy.headers.get("content-length")),
    result: module ? "hit" : "rejected",
  })
  return module
}

function verified(
  compiled: PromiseSettledResult<WebAssembly.Module>,
  digest: PromiseSettledResult<{ bytes: Uint8Array; digest: string }>,
  expected: string,
  profile: InterruptRewriteProfile,
): WebAssembly.Module | undefined {
  if (compiled.status !== "fulfilled" || digest.status !== "fulfilled") return undefined
  if (digest.value.digest !== expected) return undefined
  if (!hasRequiredImports(compiled.value, profile)) return undefined
  return compiled.value
}

let modules: InterruptModuleCache | undefined
/** Called through the existing lazy loader import, not on the synchronous spawn path. */
export function compileInterruptible(
  bytes: Uint8Array,
  profile: InterruptRewriteProfile = InterruptProfile.Ordinary,
  options?: InterruptCompileOptions,
): Promise<WebAssembly.Module> {
  modules ??= new InterruptModuleCache(16, cacheStorageAdmittedStore())
  return modules.compile(bytes, profile, options)
}

/** Internal runtime path that reserves active budget before taking a private snapshot. */
export function compileInterruptibleOwned(
  bytes: Uint8Array,
  profileOrResolver:
    | InterruptRewriteProfile
    | ((owned: Uint8Array<ArrayBuffer>) => InterruptRewriteProfile) = InterruptProfile.Ordinary,
  options?: OwnedCompileOptions,
): Promise<WebAssembly.Module> {
  modules ??= new InterruptModuleCache(16, cacheStorageAdmittedStore())
  return modules[compileOwned](bytes, profileOrResolver, options)
}

/** Internal runtime path for a VFS executable revision with O(1) warm lookup and pre-read budget. */
export function compileInterruptibleRevision(
  revisionKey: string,
  sourceBytes: number,
  readOwned: () => Promise<Uint8Array<ArrayBuffer>>,
  resolveProfile: (
    bytes: Uint8Array<ArrayBuffer>,
  ) => InterruptRewriteProfile | Promise<InterruptRewriteProfile>,
  options?: RevisionCompileOptions,
): Promise<WebAssembly.Module> {
  modules ??= new InterruptModuleCache(16, cacheStorageAdmittedStore())
  return modules.compileRevision(revisionKey, sourceBytes, readOwned, resolveProfile, options)
}

export { programStage } from "./admitted-store.js"
