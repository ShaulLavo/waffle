import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { basename, join } from "node:path"
import {
  commandProcessImports,
  stockRuntimeFs,
  type StockPreview1,
} from "../../../tools/program-wasi-command.ts"
import { Wasi } from "../core/wasi.js"
import { Signal } from "../proc/types.js"
import { createRuntime } from "../runtime.ts"
import { defineProgramPackage, installPrograms } from "../programs/index.ts"
import { runSignalCases, runtimeSignalCases } from "./signal-libc-runtime.ts"
import { TestVfs } from "./vfs-test-fs.js"

const fixtures = process.env.WAFFLE_LIBC_FIXTURES
const SIGUSR1 = 10
const SIGTERM = 15
const MODE_IGNORE = 1
const MODE_HANDLE = 2
const MODE_RAISE = 3
const MODE_QUERY = 5
const EBADF = 8
const EIO = 29
const ENOSYS = 52
const WIRE_DOMAIN_INET4 = 1
const ACCEPTED_FD = 42
const LISTEN_FD = 41

function writeWireInet4(mem: ArrayBuffer, ptr: number, lenPtr: number): void {
  const view = new DataView(mem, ptr >>> 0, 8)
  view.setUint8(0, WIRE_DOMAIN_INET4)
  view.setUint8(1, 0)
  view.setUint16(2, 4242, false)
  view.setUint8(4, 127)
  view.setUint8(5, 0)
  view.setUint8(6, 0)
  view.setUint8(7, 1)
  new DataView(mem, lenPtr >>> 0, 4).setUint32(0, 8, true)
}

type WasiNamespaces = NonNullable<ConstructorParameters<typeof Wasi>[0]["namespaces"]>

/** A Wasi on a fresh TestVfs whose runtime_fs is the stock command host's. */
function stockCommandHost(
  args: string[],
  namespaces: WasiNamespaces,
  memory: () => WebAssembly.Memory,
): { wasi: Wasi; stock: { preview1?: StockPreview1 } } {
  const wasi = new Wasi({
    args,
    env: {},
    fs: new TestVfs(),
    preopens: { "/": "/" },
    stdout() {},
    stderr() {},
    sleep() {},
    namespaces,
  })
  // The stock runtime_fs opens and truncates through the instance's own Preview 1.
  const stock: { preview1?: StockPreview1 } = {}
  wasi.extendFilesystem(stockRuntimeFs(() => stock.preview1!, memory))
  return { wasi, stock }
}

// tests/fixtures/signal-guest.c through one real runtime: each case prints and ends as it does
// natively on Linux. abort-guest.c linked as a Waffle command ends with SIGABRT.
// `bun run test:libc` builds the guests and runs this file.
test.skipIf(!fixtures)(
  "signal guest matches Linux on real runtime Workers",
  async () => {
    const read = (name: string) => new Uint8Array(readFileSync(join(fixtures!, name)))
    const guests = { signals: read("signal-guest.wasm"), abortCommand: read("abort-command.wasm") }
    const expected = runtimeSignalCases.map(({ name, stdout, end }) => ({ name, stdout, end }))
    expect(await runSignalCases(guests)).toEqual(expected)
  },
  120_000,
)

test.skipIf(!fixtures)(
  "own-memory members and pthreads use the process signal actions",
  async () => {
    const runtime = createRuntime()
    const member = "/bin/signal-members"
    const pthread = "/bin/signal-pthreads"
    try {
      await installPrograms(runtime, [
        defineProgramPackage({
          name: "signal-actions",
          programs: [member, pthread].map((path) => ({
            path,
            source: async () =>
              new Uint8Array(readFileSync(join(fixtures!, `${basename(path)}.wasm`))),
          })),
        }),
      ])
      const ok = { kind: "exited", code: 0 }
      const aborted = { kind: "signaled", code: Signal.SIGABRT }
      for (const [path, args, exit, stdout] of [
        [member, [], ok, ""],
        [pthread, [], ok, ""],
        [pthread, ["worker"], aborted, ""],
        [pthread, ["main"], aborted, "handled\n"],
      ] as const) {
        const result = await runtime.run(path, args.slice(), { deadlineMs: 60_000 })
        expect(new TextDecoder().decode(result.stderr.bytes)).toBe("")
        expect(result.exit).toMatchObject(exit)
        expect(new TextDecoder().decode(result.stdout.bytes)).toBe(stdout)
      }
    } finally {
      await runtime.dispose()
    }
  },
  300_000,
)

async function runSignalFixtureOracle(fixtureName: string, packageName: string): Promise<void> {
  const bytes = new Uint8Array(readFileSync(join(fixtures!, `${fixtureName}.wasm`)))
  const expected = readFileSync(join(import.meta.dir, `fixtures/${fixtureName}.expected`), "utf8")
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: {
      fs: new URL("../browser/fs-worker.ts", import.meta.url),
      processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url),
      preview1: new URL("../browser/preview1-worker.ts", import.meta.url),
      notification: new URL("../browser/notification-worker.ts", import.meta.url),
    },
  })
  try {
    await installPrograms(runtime, [
      defineProgramPackage({
        name: packageName,
        programs: [{ path: `/bin/${fixtureName}`, source: async () => bytes }],
      }),
    ])
    const result = await runtime.run(`/bin/${fixtureName}`, [], { deadlineMs: 30_000 })
    expect(new TextDecoder().decode(result.stderr.bytes)).toBe("")
    expect(result.exit).toEqual({ kind: "exited", code: 0, status: 0 })
    expect(new TextDecoder().decode(result.stdout.bytes)).toBe(expected)
  } finally {
    await runtime.dispose()
  }
}

test.skipIf(!fixtures)(
  "s1b-signal-dispatch fixture matches Linux oracle on real runtime Workers",
  () => runSignalFixtureOracle("s1b-signal-dispatch", "s1b-fixture"),
  120_000,
)

test.skipIf(!fixtures)(
  "s2a-sigchld-waitid fixture matches Linux oracle on real runtime Workers",
  () => runSignalFixtureOracle("s2a-sigchld-waitid", "s2a-fixture"),
  120_000,
)

test.skipIf(!fixtures)(
  "s3-timers-sleep fixture matches Linux oracle on real runtime Workers",
  () => runSignalFixtureOracle("s3-timers-sleep", "s3-fixture"),
  120_000,
)

const WASM_VALTYPE_I32 = 0x7f
const WASM_SECTION_TYPE = 1
const WASM_SECTION_IMPORT = 2
const WASM_SECTION_FUNCTION = 3
const WASM_SECTION_EXPORT = 7
const WASM_KIND_FUNC = 0

interface WasmFuncSig {
  readonly params: readonly number[]
  readonly results: readonly number[]
}

function readLebU32(bytes: Uint8Array, state: { pos: number }): number {
  let result = 0
  let shift = 0
  for (;;) {
    const byte = bytes[state.pos++]!
    result |= (byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return result >>> 0
    shift += 7
  }
}

function readWasmString(bytes: Uint8Array, state: { pos: number }): string {
  const len = readLebU32(bytes, state)
  const text = new TextDecoder().decode(bytes.subarray(state.pos, state.pos + len))
  state.pos += len
  return text
}

function skipWasmLimits(bytes: Uint8Array, state: { pos: number }): void {
  const flags = bytes[state.pos++]!
  readLebU32(bytes, state)
  if ((flags & 1) !== 0) readLebU32(bytes, state)
}

function skipNonFuncImport(bytes: Uint8Array, state: { pos: number }, kind: number): void {
  if (kind === 1) {
    state.pos++
    skipWasmLimits(bytes, state)
    return
  }
  if (kind === 2) {
    skipWasmLimits(bytes, state)
    return
  }
  if (kind === 3) {
    state.pos += 2
    return
  }
  if (kind === 4) {
    state.pos++
    readLebU32(bytes, state)
  }
}

function parseWasmTypeSection(
  bytes: Uint8Array,
  state: { pos: number },
  types: WasmFuncSig[],
): void {
  const count = readLebU32(bytes, state)
  for (let i = 0; i < count; i++) {
    state.pos++ // 0x60 func type tag
    const pCount = readLebU32(bytes, state)
    const params = Array.from({ length: pCount }, () => bytes[state.pos++]!)
    const rCount = readLebU32(bytes, state)
    const results = Array.from({ length: rCount }, () => bytes[state.pos++]!)
    types.push({ params, results })
  }
}

function parseWasmImportSection(
  bytes: Uint8Array,
  state: { pos: number },
  types: readonly WasmFuncSig[],
  funcTypeIndices: number[],
  imports: Map<string, WasmFuncSig>,
): void {
  const count = readLebU32(bytes, state)
  for (let i = 0; i < count; i++) {
    const mod = readWasmString(bytes, state)
    const name = readWasmString(bytes, state)
    const kind = bytes[state.pos++]!
    if (kind !== WASM_KIND_FUNC) {
      skipNonFuncImport(bytes, state, kind)
      continue
    }
    const typeIdx = readLebU32(bytes, state)
    funcTypeIndices.push(typeIdx)
    imports.set(`${mod}.${name}`, types[typeIdx]!)
  }
}

function parseWasmExportSection(
  bytes: Uint8Array,
  state: { pos: number },
  types: readonly WasmFuncSig[],
  funcTypeIndices: readonly number[],
  exports: Map<string, WasmFuncSig>,
): void {
  const count = readLebU32(bytes, state)
  for (let i = 0; i < count; i++) {
    const name = readWasmString(bytes, state)
    const kind = bytes[state.pos++]!
    const idx = readLebU32(bytes, state)
    if (kind === WASM_KIND_FUNC) exports.set(name, types[funcTypeIndices[idx]!]!)
  }
}

function decodeWasmFuncSignatures(bytes: Uint8Array): {
  readonly imports: ReadonlyMap<string, WasmFuncSig>
  readonly exports: ReadonlyMap<string, WasmFuncSig>
} {
  const types: WasmFuncSig[] = []
  const funcTypeIndices: number[] = []
  const imports = new Map<string, WasmFuncSig>()
  const exports = new Map<string, WasmFuncSig>()
  const state = { pos: 8 }
  while (state.pos < bytes.length) {
    const sectionId = bytes[state.pos++]!
    const sectionSize = readLebU32(bytes, state)
    const sectionEnd = state.pos + sectionSize
    if (sectionId === WASM_SECTION_TYPE) {
      parseWasmTypeSection(bytes, state, types)
    } else if (sectionId === WASM_SECTION_IMPORT) {
      parseWasmImportSection(bytes, state, types, funcTypeIndices, imports)
    } else if (sectionId === WASM_SECTION_FUNCTION) {
      const count = readLebU32(bytes, state)
      for (let i = 0; i < count; i++) funcTypeIndices.push(readLebU32(bytes, state))
    } else if (sectionId === WASM_SECTION_EXPORT) {
      parseWasmExportSection(bytes, state, types, funcTypeIndices, exports)
    }
    state.pos = sectionEnd
  }
  return { imports, exports }
}

test.skipIf(!fixtures)(
  "Wasm binary export/import hygiene: exact __waffle_signal_dispatch, claim_signal, and sigsuspend signatures on sigaction guests only",
  () => {
    const inspect = (name: string) =>
      decodeWasmFuncSignatures(new Uint8Array(readFileSync(join(fixtures!, name))))

    for (const positive of ["signal-guest.wasm", "s1b-signal-dispatch.wasm"]) {
      const info = inspect(positive)
      expect(info.exports.get("__waffle_signal_dispatch")).toEqual({
        params: [],
        results: [WASM_VALTYPE_I32],
      })
      expect(info.imports.get("runtime_proc.claim_signal")).toEqual({
        params: [WASM_VALTYPE_I32],
        results: [WASM_VALTYPE_I32],
      })
      expect(info.imports.get("runtime_proc.signal")).toEqual({
        params: [WASM_VALTYPE_I32, WASM_VALTYPE_I32],
        results: [WASM_VALTYPE_I32],
      })
      expect(info.imports.get("runtime_proc.signal_mask")).toEqual({
        params: [WASM_VALTYPE_I32, WASM_VALTYPE_I32, WASM_VALTYPE_I32],
        results: [WASM_VALTYPE_I32],
      })
    }
    expect(inspect("s1b-signal-dispatch.wasm").imports.get("runtime_proc.sigsuspend")).toEqual({
      params: [WASM_VALTYPE_I32, WASM_VALTYPE_I32],
      results: [WASM_VALTYPE_I32],
    })
    const s2aInfo = inspect("s2a-sigchld-waitid.wasm")
    expect(s2aInfo.imports.get("runtime_proc.waitid")).toEqual({
      params: [WASM_VALTYPE_I32, WASM_VALTYPE_I32, WASM_VALTYPE_I32, WASM_VALTYPE_I32],
      results: [WASM_VALTYPE_I32],
    })
    expect(s2aInfo.imports.get("runtime_proc.release_start_status")).toEqual({
      params: [WASM_VALTYPE_I32],
      results: [WASM_VALTYPE_I32],
    })
    for (const cutover of [
      "s2a-sigchld-waitid.wasm",
      "s1b-signal-dispatch.wasm",
      "libc-process.wasm",
      "libc-posix-spawn-exec.wasm",
      "process-groups.wasm",
      "job-control-shell.wasm",
      "tty-libc.wasm",
    ]) {
      const cutoverInfo = inspect(cutover)
      expect(cutoverInfo.imports.has("runtime_proc.wait")).toBe(false)
      expect(cutoverInfo.imports.has("runtime_proc.wait_pid")).toBe(false)
    }

    for (const negative of [
      "stock.wasm",
      "abort-guest.wasm",
      "abort-command.wasm",
      "kill-only.wasm",
    ]) {
      const info = inspect(negative)
      expect(info.exports.has("__waffle_signal_dispatch")).toBe(false)
      expect(info.imports.has("runtime_proc.claim_signal")).toBe(false)
      expect(info.imports.has("runtime_proc.sigsuspend")).toBe(false)
    }

    // abort() is RAISE then ABORT over runtime_proc.signal: it never touches the mask.
    const abortInfo = inspect("abort-command.wasm")
    expect(abortInfo.imports.get("runtime_proc.signal")).toEqual({
      params: [WASM_VALTYPE_I32, WASM_VALTYPE_I32],
      results: [WASM_VALTYPE_I32],
    })
    expect(abortInfo.imports.has("runtime_proc.signal_mask")).toBe(false)

    const s3Info = inspect("s3-timers-sleep.wasm")
    expect(s3Info.imports.get("runtime_proc.itimer_get")).toEqual({
      params: [WASM_VALTYPE_I32, WASM_VALTYPE_I32],
      results: [WASM_VALTYPE_I32],
    })
    expect(s3Info.imports.get("runtime_proc.itimer_set")).toEqual({
      params: [WASM_VALTYPE_I32, WASM_VALTYPE_I32, WASM_VALTYPE_I32],
      results: [WASM_VALTYPE_I32],
    })
    expect(s3Info.imports.get("runtime_proc.timer_create")).toEqual({
      params: [
        WASM_VALTYPE_I32,
        WASM_VALTYPE_I32,
        WASM_VALTYPE_I32,
        WASM_VALTYPE_I32,
        WASM_VALTYPE_I32,
        WASM_VALTYPE_I32,
      ],
      results: [WASM_VALTYPE_I32],
    })
    expect(s3Info.imports.get("runtime_proc.timer_settime")).toEqual({
      params: [WASM_VALTYPE_I32, WASM_VALTYPE_I32, WASM_VALTYPE_I32, WASM_VALTYPE_I32],
      results: [WASM_VALTYPE_I32],
    })
    expect(s3Info.imports.get("runtime_proc.timer_gettime")).toEqual({
      params: [WASM_VALTYPE_I32, WASM_VALTYPE_I32],
      results: [WASM_VALTYPE_I32],
    })
    expect(s3Info.imports.get("runtime_proc.timer_getoverrun")).toEqual({
      params: [WASM_VALTYPE_I32],
      results: [WASM_VALTYPE_I32],
    })
    expect(s3Info.imports.get("runtime_proc.timer_delete")).toEqual({
      params: [WASM_VALTYPE_I32],
      results: [WASM_VALTYPE_I32],
    })
    expect(s3Info.imports.get("runtime_proc.clock_nanosleep")).toEqual({
      params: [WASM_VALTYPE_I32, WASM_VALTYPE_I32, WASM_VALTYPE_I32, WASM_VALTYPE_I32],
      results: [WASM_VALTYPE_I32],
    })

    const sleepWaffleImports = Array.from(inspect("s3-sleep-waffle.wasm").imports.keys()).filter(
      (key) => key.startsWith("runtime_proc."),
    )
    expect(sleepWaffleImports).toEqual(["runtime_proc.clock_nanosleep"])

    const sleepStockInfo = inspect("s3-sleep-stock.wasm")
    const sleepStockRuntimeProc = Array.from(sleepStockInfo.imports.keys()).filter((key) =>
      key.startsWith("runtime_proc."),
    )
    expect(sleepStockRuntimeProc).toEqual([])
    expect(sleepStockInfo.imports.has("wasi_snapshot_preview1.poll_oneoff")).toBe(true)
  },
)

function stubMissingImports(
  module: WebAssembly.Module,
  namespaces: Record<string, Record<string, (...args: number[]) => number>>,
): void {
  for (const imp of WebAssembly.Module.imports(module)) {
    const ns = namespaces[imp.module]
    if (!ns || Object.hasOwn(ns, imp.name)) continue
    ns[imp.name] = () => -ENOSYS
  }
}

test.skipIf(!fixtures)(
  "I11 rollback: failed sigaction(HANDLE) restores action_set=0 so subsequent query reads inherited SIG_IGN",
  () => {
    const module = new WebAssembly.Module(readFileSync(join(fixtures!, "s1b-signal-dispatch.wasm")))
    const bound: { memory?: WebAssembly.Memory; dispatch?: unknown } = {}
    const procBase = commandProcessImports(
      () => bound.memory!,
      "/",
      () => bound.dispatch,
    )
    expect(procBase.signal(SIGTERM, MODE_IGNORE)).toBe(0)
    let failedHandleOnce = false
    let queriesAfterFail = 0
    const runtimeProc: Record<string, (...args: number[]) => number> = {
      ...procBase,
      signal(sig: number, mode: number): number {
        if (sig === SIGTERM && mode === MODE_HANDLE && !failedHandleOnce) {
          failedHandleOnce = true
          return -EIO
        }
        if (sig === SIGTERM && mode === MODE_QUERY && failedHandleOnce) {
          queriesAfterFail++
        }
        return procBase.signal(sig, mode)
      },
    }
    const runtimeNet: Record<string, (...args: number[]) => number> = {}
    stubMissingImports(module, {
      runtime_proc: runtimeProc,
      runtime_net: runtimeNet,
    })
    const { wasi, stock } = stockCommandHost(
      ["s1b-signal-dispatch", "rollback-probe", "0", "0"],
      { runtime_proc: runtimeProc, runtime_net: runtimeNet },
      () => bound.memory!,
    )
    const imports = wasi.imports(module)
    stock.preview1 = imports.wasi_snapshot_preview1 as unknown as StockPreview1
    const instance = new WebAssembly.Instance(module, imports)
    bound.memory = instance.exports.memory as WebAssembly.Memory
    bound.dispatch = instance.exports.__waffle_signal_dispatch
    expect(wasi.start(instance)).toBe(0)
    expect(failedHandleOnce).toBe(true)
    expect(queriesAfterFail).toBe(1)
    expect(procBase.signal(SIGTERM, MODE_QUERY)).toBe(MODE_IGNORE)
  },
)

test.skipIf(!fixtures)(
  "accept4 and recvfrom commit caller sockaddr/addrlen outputs before deferred signal handlers run",
  () => {
    const module = new WebAssembly.Module(readFileSync(join(fixtures!, "s1b-signal-dispatch.wasm")))
    const bound: { memory?: WebAssembly.Memory; dispatch?: unknown } = {}
    const procBase = commandProcessImports(
      () => bound.memory!,
      "/",
      () => bound.dispatch,
    )
    let connClosed = false
    const runtimeProc: Record<string, (...args: number[]) => number> = { ...procBase }
    const runtimeNet: Record<string, (...args: number[]) => number> = {
      accept4(
        fd: number,
        addrPtr: number,
        addrLenPtr: number,
        _flags: number,
        outFdPtr: number,
      ): number {
        if (fd !== LISTEN_FD) return EBADF
        writeWireInet4(bound.memory!.buffer, addrPtr, addrLenPtr)
        new DataView(bound.memory!.buffer, outFdPtr >>> 0, 4).setUint32(0, ACCEPTED_FD, true)
        // Queue SIGUSR1 while inside defer_enter; must run only AFTER decode_sockaddr completes.
        procBase.signal(SIGUSR1, MODE_RAISE)
        return 0
      },
      recvfrom(
        fd: number,
        bufPtr: number,
        len: number,
        _flags: number,
        _addrPtr: number,
        addrLenPtr: number,
        outLenPtr: number,
        outFlagsPtr: number,
      ): number {
        if (fd !== ACCEPTED_FD || connClosed) return EBADF
        const payload = new TextEncoder().encode("DATA")
        const count = Math.min(len >>> 0, payload.length)
        new Uint8Array(bound.memory!.buffer, bufPtr >>> 0, count).set(payload.subarray(0, count))
        const view = new DataView(bound.memory!.buffer)
        view.setUint32(outLenPtr >>> 0, count, true)
        view.setUint32(outFlagsPtr >>> 0, 0, true)
        // A stream socket reports no source; libc asks getpeername instead.
        view.setUint32(addrLenPtr >>> 0, 0, true)
        // Queue SIGUSR1 while inside defer_enter; handler closes ACCEPTED_FD, so getpeername
        // MUST have completed before the handler runs.
        procBase.signal(SIGUSR1, MODE_RAISE)
        return 0
      },
      getpeername(fd: number, addrPtr: number, addrLenPtr: number): number {
        if (fd !== ACCEPTED_FD || connClosed) return EBADF
        writeWireInet4(bound.memory!.buffer, addrPtr, addrLenPtr)
        return 0
      },
    }
    stubMissingImports(module, {
      runtime_proc: runtimeProc,
      runtime_net: runtimeNet,
    })
    const { wasi, stock } = stockCommandHost(
      ["s1b-signal-dispatch", "sockaddr-defer-probe", String(LISTEN_FD), "0"],
      { runtime_proc: runtimeProc, runtime_net: runtimeNet },
      () => bound.memory!,
    )
    const imports = wasi.imports(module)
    const preview1Base = imports.wasi_snapshot_preview1 as Record<
      string,
      (...args: number[]) => number
    >
    const preview1 = {
      ...preview1Base,
      fd_close(fd: number): number {
        if (fd === ACCEPTED_FD) {
          connClosed = true
          return 0
        }
        return preview1Base.fd_close!(fd)
      },
    }
    stock.preview1 = preview1 as unknown as StockPreview1
    const instance = new WebAssembly.Instance(module, {
      ...imports,
      wasi_snapshot_preview1: preview1,
    })
    bound.memory = instance.exports.memory as WebAssembly.Memory
    bound.dispatch = instance.exports.__waffle_signal_dispatch
    expect(wasi.start(instance)).toBe(0)
    expect(connClosed).toBe(true)
  },
)
