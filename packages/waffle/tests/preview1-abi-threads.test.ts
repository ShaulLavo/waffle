import { expect, test } from "bun:test"
import { inspectDefaultLauncherAbi } from "../core/preview1-abi.js"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { InterruptModuleCache } from "../interrupt/loader-internal.js"
import { rewriteInterrupts } from "../interrupt/rewriter.js"
import { declareThreadModule } from "../memory/declarations.js"
import { pages } from "../memory/reservations.js"
import { ExecutableBindingStore } from "../proc/bindings.js"
import { ExecutableRegistry } from "../proc/registry.js"
import { ExecutableFormatError } from "../proc/start-failure.js"

const I32 = 0x7f
const I64 = 0x7e
const SHARED_WITH_MAXIMUM = 3
const UNSHARED_WITH_MAXIMUM = 1

interface FunctionImport {
  readonly module: string
  readonly name: string
  readonly params: readonly number[]
  readonly results: readonly number[]
}

interface ThreadedShape {
  readonly imports?: readonly FunctionImport[]
  /** The memory import's module, name and limits flags; `null` imports no memory. */
  readonly memory?: {
    readonly module: string
    readonly name: string
    readonly flags: number
  } | null
  readonly definesMemory?: boolean
  readonly exportsMemory?: boolean
  /** `wasi_thread_start`'s parameters; `null` leaves it unexported. */
  readonly threadStart?: readonly number[] | null
}

const spawn: FunctionImport = {
  module: "wasi",
  name: "thread-spawn",
  params: [I32],
  results: [I32],
}
const write: FunctionImport = {
  module: "wasi_snapshot_preview1",
  name: "fd_write",
  params: [I32, I32, I32, I32],
  results: [I32],
}
const sharedEnvMemory = { module: "env", name: "memory", flags: SHARED_WITH_MAXIMUM }

const unsigned = (value: number): number[] => {
  const bytes: number[] = []
  do {
    const next = Math.floor(value / 128)
    bytes.push((value & 127) | (next ? 128 : 0))
    value = next
  } while (value)
  return bytes
}
const text = (value: string) => {
  const bytes = Array.from(new TextEncoder().encode(value))
  return unsigned(bytes.length).concat(bytes)
}
const vector = (items: readonly number[][]) => unsigned(items.length).concat(...items)
const section = (id: number, body: number[]) => [id].concat(unsigned(body.length), body)
const signature = (params: readonly number[], results: readonly number[]) =>
  [0x60].concat(unsigned(params.length), params, unsigned(results.length), results)

/**
 * A threaded Preview 1 module: by default `wasi.thread-spawn`, one shared `env.memory`, `_start`
 * and `wasi_thread_start: (i32, i32) -> ()`. Each option bends one part of that shape.
 */
function threadedModule(shape: ThreadedShape = {}): Uint8Array<ArrayBuffer> {
  const imports = shape.imports ?? [spawn]
  const startParams = shape.threadStart === undefined ? [I32, I32] : shape.threadStart
  const memory = shape.memory === undefined ? sharedEnvMemory : shape.memory
  const types = imports.map((entry) => signature(entry.params, entry.results))
  types.push(signature([], []), signature(startParams ?? [], []))
  const importEntries = imports.map((entry, index) =>
    text(entry.module).concat(text(entry.name), [0], unsigned(index)),
  )
  if (memory)
    importEntries.push(text(memory.module).concat(text(memory.name), [2, memory.flags, 1, 2]))
  const n = imports.length
  const exports = [text("_start").concat([0], unsigned(n))]
  if (startParams) exports.push(text("wasi_thread_start").concat([0], unsigned(n + 1)))
  if (shape.exportsMemory) exports.push(text("memory").concat([2, 0]))
  const sections = [section(1, vector(types)), section(2, vector(importEntries))]
  sections.push(section(3, vector([unsigned(n), unsigned(n + 1)])))
  if (shape.definesMemory) sections.push(section(5, vector([[SHARED_WITH_MAXIMUM, 1, 2]])))
  sections.push(
    section(7, vector(exports)),
    section(
      10,
      vector([
        [2, 0, 0x0b],
        [2, 0, 0x0b],
      ]),
    ),
  )
  return new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0].concat(...sections))
}

const supervised = (bytes: Uint8Array) =>
  rewriteInterrupts(bytes, { profile: InterruptProfile.Supervised, interval: 1 })
const source = (bytes: Uint8Array) => inspectDefaultLauncherAbi(bytes, { rewritten: false })
const admitted = (bytes: Uint8Array) => inspectDefaultLauncherAbi(bytes, { rewritten: true })
const reasonOf = (summary: ReturnType<typeof source>) => (summary.valid ? "" : summary.reason)

test("the threaded Preview 1 shape validates from source and after the supervised rewrite", () => {
  const bytes = threadedModule({ imports: [spawn, write] })
  expect(source(bytes)).toEqual({ valid: true })
  // A re-export of the imported memory is the same memory and stays allowed.
  expect(source(threadedModule({ exportsMemory: true }))).toEqual({ valid: true })
  const rewritten = supervised(bytes)
  expect(admitted(rewritten)).toEqual({ valid: true })
  // The rewriter's supervised waits are accepted only on its own output.
  expect(reasonOf(source(rewritten))).toContain("unsupported import runtime_proc.__waffle_fatal")
})

test("thread_id takes no argument and returns one i32 before and after rewriting", () => {
  const identity = { module: "runtime_proc", name: "thread_id", params: [], results: [I32] }
  const bytes = threadedModule({ imports: [spawn, identity] })
  expect(source(bytes)).toEqual({ valid: true })
  expect(admitted(supervised(bytes))).toEqual({ valid: true })
  for (const shape of [{ params: [I32] }, { results: [I64] }, { results: [] }]) {
    const invalid = threadedModule({ imports: [spawn, { ...identity, ...shape }] })
    expect(reasonOf(source(invalid))).toBe("invalid import signature for runtime_proc.thread_id")
    expect(() => supervised(invalid)).toThrow("invalid runtime_proc.thread_id signature")
  }
})

test("thread_id_of takes one i32 selector and returns one i32 before and after rewriting", () => {
  const lookup = { module: "runtime_proc", name: "thread_id_of", params: [I32], results: [I32] }
  const bytes = threadedModule({ imports: [spawn, lookup] })
  expect(source(bytes)).toEqual({ valid: true })
  expect(admitted(supervised(bytes))).toEqual({ valid: true })
  for (const shape of [
    { params: [] },
    { params: [I64] },
    { params: [I32, I32] },
    { results: [] },
  ]) {
    const invalid = threadedModule({ imports: [spawn, { ...lookup, ...shape }] })
    expect(reasonOf(source(invalid))).toBe("invalid import signature for runtime_proc.thread_id_of")
    expect(() => supervised(invalid)).toThrow("invalid runtime_proc.thread_id_of signature")
  }
})

test("supervised wait imports must be rewritten bytes of a threaded image, in pairs, typed exactly", () => {
  const wait32 = {
    module: "runtime_proc",
    name: "__waffle_wait32",
    params: [I32, I32, I64, I32],
    results: [I32],
  }
  const wait64 = {
    module: "runtime_proc",
    name: "__waffle_wait64",
    params: [I32, I64, I64, I32],
    results: [I32],
  }
  expect(admitted(threadedModule({ imports: [spawn, wait32, wait64] }))).toEqual({ valid: true })
  expect(reasonOf(source(threadedModule({ imports: [spawn, wait32, wait64] })))).toBe(
    "unsupported import runtime_proc.__waffle_wait32",
  )
  expect(reasonOf(admitted(threadedModule({ imports: [spawn, wait32] })))).toBe(
    "supervised waits are imported as a pair",
  )
  expect(
    reasonOf(
      admitted(threadedModule({ imports: [spawn, { ...wait64, params: [I32, I32, I64, I32] }] })),
    ),
  ).toBe("invalid import signature for runtime_proc.__waffle_wait64")
  // A process image (no thread-spawn) never takes supervised waits or an imported memory.
  const unthreaded = threadedModule({ imports: [wait32, wait64], exportsMemory: true })
  expect(reasonOf(admitted(unthreaded))).toBe("only a threaded guest may import env.memory")
  const ownMemory = threadedModule({
    imports: [wait32, wait64],
    memory: null,
    definesMemory: true,
    exportsMemory: true,
  })
  expect(reasonOf(admitted(ownMemory))).toBe("supervised waits require a threaded guest")
})

test("each part of the threaded shape is checked exactly", () => {
  const cases: [ThreadedShape, string][] = [
    [{ imports: [{ ...spawn, results: [] }] }, "invalid import signature for wasi.thread-spawn"],
    [{ imports: [{ ...spawn, params: [I64] }] }, "invalid import signature for wasi.thread-spawn"],
    [
      { imports: [spawn, { ...spawn, name: "thread-exit" }] },
      "unsupported import wasi.thread-exit",
    ],
    [
      { memory: { ...sharedEnvMemory, flags: UNSHARED_WITH_MAXIMUM } },
      "imported env.memory must be shared with a maximum",
    ],
    [{ memory: { ...sharedEnvMemory, name: "heap" } }, "unsupported memory import env.heap"],
    [
      { memory: null, definesMemory: true, exportsMemory: true },
      "threaded guest must import one shared env.memory and define no memory",
    ],
    [
      { definesMemory: true },
      "threaded guest must import one shared env.memory and define no memory",
    ],
    [{ threadStart: null }, "threaded guest must export wasi_thread_start: (i32, i32) -> ()"],
    [{ threadStart: [I32] }, "threaded guest must export wasi_thread_start: (i32, i32) -> ()"],
    [{ threadStart: [I32, I64] }, "threaded guest must export wasi_thread_start: (i32, i32) -> ()"],
    [
      { imports: [spawn, { ...write, name: "mystery" }] },
      "unsupported import wasi_snapshot_preview1.mystery",
    ],
  ]
  for (const [shape, reason] of cases) expect(reasonOf(source(threadedModule(shape)))).toBe(reason)
})

/** A raw VFS executable registry over in-memory files, compiled as the default launcher does. */
function rawRegistry(files: ReadonlyMap<string, Uint8Array>): ExecutableRegistry {
  const cache = new InterruptModuleCache(4)
  return new ExecutableRegistry({
    bindings: new ExecutableBindingStore({
      statFileIdentity: async () => undefined,
      inFlightHostWrite: () => undefined,
      setHostWriteObserver: () => {},
    }),
    acquireLease: async (path) => {
      const bytes = files.get(path)
      if (!bytes) return undefined
      return {
        path,
        fileIdentity: `f:${path}`,
        contentVersion: "c:1",
        size: bytes.byteLength,
        prefix: bytes.subarray(0, 8),
        retain() {},
        readAll: async () => new Uint8Array(bytes),
        release() {},
      }
    },
    probe: async () => undefined,
    compileRawWasm: async (lease) => {
      const module = await cache.compileRevision(
        `${lease.fileIdentity}\0${lease.contentVersion}`,
        lease.size,
        () => lease.readAll(lease.size),
        () => InterruptProfile.Supervised,
      )
      const declaration = {
        initialPages: pages(1),
        actualMaximumPages: pages(2),
        sourceMaximumPages: pages(2),
      }
      declareThreadModule(module, declaration)
      return module
    },
    rawWasmAdapter: "waffle-preview1",
    rawWasmExecution: Object.freeze({
      kind: "guest",
      launch: () => ({ terminate() {} }),
    }),
  })
}

async function resolveError(registry: ExecutableRegistry, path: string): Promise<unknown> {
  try {
    await registry.resolve(path)
  } catch (error) {
    return error
  }
  throw new Error(`${path} resolved`)
}

test("a threaded raw VFS module with a bad import is refused by the ABI before exec commit", async () => {
  const registry = rawRegistry(
    new Map([
      ["/bin/threaded", threadedModule({ imports: [spawn, write] })],
      ["/bin/bad-import", threadedModule({ imports: [spawn, { ...write, name: "mystery" }] })],
      ["/bin/bad-spawn", threadedModule({ imports: [{ ...spawn, results: [] }] })],
    ]),
  )
  // A well-formed threaded module passes the ABI and resolves for the default launcher.
  ;(await registry.resolve("/bin/threaded")).lease?.release()
  for (const [path, reason] of [
    ["/bin/bad-import", "unsupported import wasi_snapshot_preview1.mystery"],
    ["/bin/bad-spawn", "invalid import signature for wasi.thread-spawn"],
  ]) {
    const error = await resolveError(registry, path!)
    expect(error).toBeInstanceOf(ExecutableFormatError)
    expect(String(error)).toContain(`${path}: ${reason}`)
  }
})
