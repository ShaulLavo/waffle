import { normalize } from "../../core/path.js"
import { ExecutableBindingStore } from "../../proc/bindings.js"
import {
  ExecutableRegistry,
  type CommandExecutable,
  type Executable,
  type ExecutableLeaseHandle,
  type RegisteredExecutable,
  type ScriptExecutable,
  type VfsExecutableProvider,
} from "../../proc/registry.js"
import type { VfsEngine } from "../../vfs/engine.js"
import { DEFAULT_EXEC_CALLER } from "../../vfs/engine-host-ops.js"
import { ESTALE as WASI_ESTALE } from "../../core/control/errno.js"
import { Errno, isVfsErrnoError } from "../../vfs/errno.js"
import type { FsContextTable } from "../../vfs/kernel/process-table.js"
import {
  EXEC_LEASE_PREFIX_BYTES,
  type CallerContext,
  type ExecutableCwdContext,
  type VfsExecutableLease,
} from "../../vfs/types.js"
import type { HostExecutableProbe } from "../../vfs/worker/protocol.js"
import type { TestVfs } from "../vfs-test-fs.js"
import { lookupProcessPath } from "./process-path-lookup.js"

const POSIX_TO_WASI: Readonly<Record<number, number>> = {
  [Errno.EACCES]: 2,
  [Errno.ELOOP]: 32,
  [Errno.ENOENT]: 44,
  [Errno.ENOTDIR]: 54,
  [Errno.ESTALE]: WASI_ESTALE,
}

function normalizeVfsError(err: unknown): never {
  if (isVfsErrnoError(err)) {
    throw Object.assign(new Error(err.message), { errno: POSIX_TO_WASI[err.errno] ?? 29 })
  }
  throw err
}

function normalizeEntry(
  executable: Executable | ScriptExecutable | CommandExecutable,
): RegisteredExecutable | ScriptExecutable {
  if ("command" in executable) return Object.freeze({ command: executable.command })
  if ("script" in executable) return Object.freeze({ ...executable })
  return Object.freeze({ ...executable, interruptible: executable.interruptible ?? false })
}

function wrapEngineLease(lease: VfsExecutableLease): ExecutableLeaseHandle {
  let refs = 1
  let released = false
  return {
    path: lease.path,
    fileIdentity: lease.fileIdentity,
    contentVersion: lease.contentVersion,
    size: Number(lease.size),
    prefix: lease.prefix,
    retain() {
      if (released) throw new Error("Cannot retain released lease")
      refs++
    },
    readAll(maxBytes: number) {
      // As the kernel worker does, a lease read reports a VFS errno in the WASI space.
      return lease.readAll(maxBytes).catch(normalizeVfsError)
    },
    release() {
      if (released) return
      refs--
      if (refs > 0) return
      released = true
      void lease.release()
    },
  }
}

export interface EngineExecutableRegistryFixture {
  readonly registry: ExecutableRegistry
  readonly bindings: ExecutableBindingStore<RegisteredExecutable | ScriptExecutable>
  /** Bind `path` immediately to the current file revision on `engine`. */
  register(
    path: string,
    executable: Executable | ScriptExecutable | CommandExecutable,
  ): Promise<() => void>
}

/** Build a VFS-lease-backed `ExecutableRegistry` directly over a `VfsEngine` for unit tests. */
export function createEngineExecutableRegistry(
  engine: VfsEngine,
  processTable?: FsContextTable,
  caller: CallerContext = DEFAULT_EXEC_CALLER,
): EngineExecutableRegistryFixture {
  const bindings = new ExecutableBindingStore<RegisteredExecutable | ScriptExecutable>({
    statFileIdentity: (path) => engine.statFileIdentity(path),
    inFlightHostWrite: () => undefined,
    setHostWriteObserver: () => {},
  })
  const acquireLease = async (
    path: string,
    cwdContext?: ExecutableCwdContext,
  ): Promise<ExecutableLeaseHandle | undefined> => {
    try {
      const lease =
        cwdContext && processTable
          ? await processTable.withCwdRefForContext(cwdContext, (cwd) =>
              engine.acquireExecutableLease(
                path,
                caller,
                cwd ? { cwd, allowRelative: true } : { allowRelative: true },
              ),
            )
          : await engine.acquireExecutableLease(path, caller)
      return lease ? wrapEngineLease(lease) : undefined
    } catch (err) {
      normalizeVfsError(err)
    }
  }
  const probe = async (
    path: string,
    cwdContext?: ExecutableCwdContext,
  ): Promise<HostExecutableProbe | undefined> => {
    try {
      const p =
        cwdContext && processTable
          ? await processTable.withCwdRefForContext(cwdContext, (cwd) =>
              engine.probeExecutable(
                path,
                caller,
                cwd ? { cwd, allowRelative: true } : { allowRelative: true },
              ),
            )
          : await engine.probeExecutable(path, caller)
      if (!p) return undefined
      return {
        path: p.path,
        fileIdentity: p.fileIdentity,
        contentVersion: p.contentVersion,
        metadataVersion: p.metadataVersion,
        entryVersion: p.entryVersion,
        size: Number(p.size),
        ...(p.verifiedDigest !== undefined ? { verifiedDigest: p.verifiedDigest } : {}),
        prefix: p.prefix,
      }
    } catch (err) {
      normalizeVfsError(err)
    }
  }
  const provider: VfsExecutableProvider = {
    bindings,
    acquireLease,
    probe,
    compileRawWasm: async () => {
      throw new Error("raw wasm compilation not configured in engine test fixture")
    },
    rawWasmAdapter: "waffle-preview1",
    rawWasmExecution: Object.freeze({
      kind: "guest",
      threads: "refuse",
      launch: () => {
        throw new Error("raw wasm launch not configured in engine test fixture")
      },
    }),
  }
  const registry = new ExecutableRegistry(provider)
  return {
    registry,
    bindings,
    async register(path, executable) {
      const token = bindings.reservePath(path, normalizeEntry(executable))
      const rev = await engine.statFileIdentity(path)
      if (rev) token.bind(rev)
      return () => token.dispose()
    },
  }
}

export interface MockVfsFileSpec {
  readonly kind: "file" | "dir" | "socket" | "other"
  readonly executable?: boolean
  readonly bytes?: Uint8Array
  readonly fileIdentity?: string
  readonly contentVersion?: string
}

export interface MockVfsRegistryFixture {
  readonly registry: ExecutableRegistry
  readonly bindings: ExecutableBindingStore<RegisteredExecutable | ScriptExecutable>
  register(path: string, executable: Executable | ScriptExecutable | CommandExecutable): () => void
  unregister(path: string): void
}

/** Build a lightweight VFS-lease `ExecutableRegistry` backed by a lookup callback or `TestVfs`. */
export function createMockVfsExecutableRegistry(options: {
  readonly lookup: (
    path: string,
    cwdContext?: ExecutableCwdContext,
  ) => Promise<MockVfsFileSpec | undefined> | MockVfsFileSpec | undefined
  readonly read?: (
    path: string,
    cwdContext?: ExecutableCwdContext,
  ) => Promise<Uint8Array | undefined> | Uint8Array | undefined
  readonly revisionForPath?: (
    path: string,
  ) => { readonly fileIdentity: string; readonly contentVersion: string } | undefined
}): MockVfsRegistryFixture {
  const disposers = new Map<string, () => void>()
  const revFor = (path: string, spec?: MockVfsFileSpec) => ({
    fileIdentity:
      spec?.fileIdentity ?? options.revisionForPath?.(path)?.fileIdentity ?? `mock:${path}`,
    contentVersion:
      spec?.contentVersion ?? options.revisionForPath?.(path)?.contentVersion ?? "mock:c:1",
  })
  const bindings = new ExecutableBindingStore<RegisteredExecutable | ScriptExecutable>({
    statFileIdentity: async (path) => revFor(path),
    inFlightHostWrite: () => undefined,
    setHostWriteObserver: () => {},
  })
  const toProbe = async (
    rawPath: string,
    cwdContext?: ExecutableCwdContext,
  ): Promise<{ readonly probe: HostExecutableProbe; readonly bytes: Uint8Array } | undefined> => {
    const spec = await options.lookup(rawPath, cwdContext)
    if (!spec) return undefined
    if (spec.kind !== "file" || !spec.executable) {
      const msg =
        spec.kind === "dir" ? `cannot execute directory: ${rawPath}` : `not executable: ${rawPath}`
      throw Object.assign(new Error(msg), { errno: 2 })
    }
    const norm = normalize(rawPath)
    const bytes = spec.bytes ?? (await options.read?.(norm, cwdContext)) ?? new Uint8Array(0)
    const rev = revFor(norm, spec)
    return {
      bytes,
      probe: {
        path: norm,
        fileIdentity: rev.fileIdentity,
        contentVersion: rev.contentVersion,
        metadataVersion: "mock:m:1",
        entryVersion: `mock:e:${norm}`,
        size: bytes.byteLength,
        prefix: bytes.subarray(0, EXEC_LEASE_PREFIX_BYTES),
      },
    }
  }
  const provider: VfsExecutableProvider = {
    bindings,
    async probe(path, cwdContext) {
      const hit = await toProbe(path, cwdContext)
      return hit?.probe
    },
    async acquireLease(path, cwdContext) {
      const hit = await toProbe(path, cwdContext)
      if (!hit) return undefined
      return {
        path: hit.probe.path,
        fileIdentity: hit.probe.fileIdentity,
        contentVersion: hit.probe.contentVersion,
        size: hit.probe.size,
        prefix: hit.probe.prefix,
        retain() {},
        async readAll() {
          return new Uint8Array(hit.bytes)
        },
        release() {},
      }
    },
    compileRawWasm: async () => {
      throw new Error("raw wasm compilation not configured in mock fixture")
    },
    rawWasmAdapter: "waffle-preview1",
    rawWasmExecution: Object.freeze({
      kind: "guest",
      threads: "refuse",
      launch: () => {
        throw new Error("raw wasm launch not configured in mock fixture")
      },
    }),
  }
  const registry = new ExecutableRegistry(provider)
  return {
    registry,
    bindings,
    register(path, executable) {
      const norm = normalize(path)
      disposers.get(norm)?.()
      const token = bindings.reservePath(norm, normalizeEntry(executable))
      const rev = options.revisionForPath ? options.revisionForPath(norm) : revFor(norm)
      if (rev) token.bind(rev)
      const dispose = () => {
        token.dispose()
        if (disposers.get(norm) === dispose) disposers.delete(norm)
      }
      disposers.set(norm, dispose)
      return dispose
    },
    unregister(path) {
      const norm = normalize(path)
      disposers.get(norm)?.()
      disposers.delete(norm)
    },
  }
}

/** Resolve exact no-follow regular-file identity in `TestVfs` (matches VFS `statFileIdentity`). */
export function testVfsFileRevision(
  fs: TestVfs,
  path: string,
): { readonly fileIdentity: string; readonly contentVersion: string } | undefined {
  const relative = path.replace(/^\/+/, "").replace(/^(?:\.\.\/)+/, "") || "."
  const resolved = fs.resolve(fs.preopen("/"), relative, false, true)
  if (typeof resolved === "number" || resolved.node === undefined) return undefined
  const st = fs.stat(resolved.node)
  if (st.kind !== "file") return undefined
  return { fileIdentity: `testvfs:${st.ino64}`, contentVersion: "testvfs:c:1" }
}

/** Convenience lookup adapter from `TestVfs` to `MockVfsFileSpec` (follows symlinks with loop check). */
export function lookupTestVfsExecutable(fs: TestVfs, path: string): MockVfsFileSpec | undefined {
  let current = path
  for (let hop = 0; hop <= 40; hop++) {
    const entry = lookupProcessPath(fs, current)
    if (!entry) return undefined
    if (entry.kind === "file") {
      const rev = testVfsFileRevision(fs, entry.path)
      return {
        kind: "file",
        executable: entry.executable,
        bytes: fs.readFile(entry.path),
        ...(rev ? { fileIdentity: rev.fileIdentity, contentVersion: rev.contentVersion } : {}),
      }
    }
    if (entry.kind !== "symlink") return { kind: entry.kind }
    const base = normalize(current)
    const parentDir = base.slice(0, base.lastIndexOf("/")) || "/"
    current = entry.target.startsWith("/")
      ? entry.target
      : `${parentDir === "/" ? "" : parentDir}/${entry.target}`
  }
  throw Object.assign(new Error(`symlink loop: ${path}`), { errno: 32 })
}
