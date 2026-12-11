import {
  WASM_MEMORY_NAME,
  WasmForkImport,
  WasmImportModule,
  WasmJsKind,
} from "../memory/wasm-format.ts"
import { SeekWhence } from "../core/seek-whence.ts"
import {
  arrayAppend,
  typedArrayLength,
  Uint8ArrayConstructor,
  Int32ArrayConstructor,
  BigInt64ArrayConstructor,
  DataViewConstructor,
  wasmMemoryBuffer,
  wasmMemoryByteLength,
  dataViewGetUint32,
  dataViewSetUint32,
  dataViewSetBigUint64,
  typedArraySet,
  typedArrayFill,
  cryptoGetRandomValues,
  objectCreate,
  objectHasOwn,
  objectKeys,
  wasmModuleImports,
} from "../proc/intrinsics.ts"
import { Filestat, writeFilestat } from "../core/wasi/filestat.ts"
import { Fdstat, Iovec } from "../core/wasi/layout.ts"
import { EFAULT, EINVAL, EIO } from "../core/control/errno.ts"
import { guestProcExit, type GuestTerminal } from "./entry.ts"
import type { ThreadLane } from "./lane.ts"
import { ThreadOp, ThreadResultKind, type GuestSpan, type ThreadOperation } from "./protocol.ts"

/** The `WasmImportModule.RuntimeProc` exec import, which the thread route refuses. */
const RUNTIME_PROC_EXEC = "exec"

/** Bytes of a number written to a WASI result pointer: `size` is 32-bit, `filesize` 64-bit. */
const ResultWidth = {
  U32: Int32ArrayConstructor.BYTES_PER_ELEMENT as 4,
  U64: BigInt64ArrayConstructor.BYTES_PER_ELEMENT as 8,
} as const
type ResultWidth = (typeof ResultWidth)[keyof typeof ResultWidth]

const encoder = new TextEncoder()
const encode = TextEncoder.prototype.encode
const apply = Reflect.apply
const now = performance.now.bind(performance)
const origin = performance.timeOrigin
const floor = Math.floor
const integer = Number.isSafeInteger
const number = Number
const bigint = BigInt
type GuestFunction = (...args: never[]) => number | void
export interface GuestImportOptions {
  readonly memory: WebAssembly.Memory
  readonly lane: ThreadLane
  readonly terminal: GuestTerminal
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly interrupt: Readonly<Record<string, GuestFunction>>
}
class GuestFault extends Error {}
class GuestMemory {
  constructor(readonly memory: WebAssembly.Memory) {}
  span(pointer: number, length: number): Uint8Array {
    const address = pointer >>> 0
    if (!integer(length) || length < 0 || address > wasmMemoryByteLength(this.memory) - length)
      throw new GuestFault()
    return new Uint8ArrayConstructor(wasmMemoryBuffer(this.memory), address, length)
  }
  view(): DataView {
    return new DataViewConstructor(wasmMemoryBuffer(this.memory))
  }
  u32(pointer: number, value: number): void {
    this.span(pointer, 4)
    dataViewSetUint32(this.view(), pointer >>> 0, value, true)
  }
  u64(pointer: number, value: bigint): void {
    this.span(pointer, 8)
    dataViewSetBigUint64(this.view(), pointer >>> 0, value, true)
  }
  u64Number(pointer: number, value: number): void {
    this.u64(pointer, bigint(value))
  }
  iovecs(pointer: number, count: number): GuestSpan[] {
    const size = count >>> 0
    this.span(pointer, size * Iovec.Bytes)
    const view = this.view()
    const spans: GuestSpan[] = []
    for (let i = 0; i < size; i++) {
      const at = (pointer >>> 0) + i * Iovec.Bytes
      const address = dataViewGetUint32(view, at, true)
      const length = dataViewGetUint32(view, at + Iovec.BufLen, true)
      this.span(address, length)
      arrayAppend(spans, { address, length })
    }
    return spans
  }
}
interface Strings {
  readonly values: readonly Uint8Array[]
  readonly size: number
}
function strings(values: readonly string[]): Strings {
  const result: Uint8Array[] = []
  let size = 0
  for (let i = 0; i < values.length; i++) {
    const bytes: Uint8Array = apply(encode, encoder, [`${values[i]}\0`])
    arrayAppend(result, bytes)
    size += typedArrayLength(bytes)
  }
  return { values: result, size }
}
function environment(env: Readonly<Record<string, string>>): Strings {
  const keys = objectKeys(env)
  const values: string[] = []
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!
    arrayAppend(values, `${key}=${env[key]}`)
  }
  return strings(values)
}
function stringSizes(memory: GuestMemory, values: Strings, count: number, size: number): number {
  memory.span(count, 4)
  memory.span(size, 4)
  memory.u32(count, values.values.length)
  memory.u32(size, values.size)
  return 0
}
function writeStrings(
  memory: GuestMemory,
  values: Strings,
  pointers: number,
  buffer: number,
): number {
  memory.span(pointers, values.values.length * 4)
  memory.span(buffer, values.size)
  let cursor = buffer >>> 0
  for (let i = 0; i < values.values.length; i++) {
    const value = values.values[i]!
    memory.u32((pointers >>> 0) + i * 4, cursor)
    typedArraySet(memory.span(cursor, typedArrayLength(value)), value)
    cursor += typedArrayLength(value)
  }
  return 0
}
function guarded(lane: ThreadLane, run: () => number): number {
  lane.check()
  try {
    return run()
  } catch (error) {
    if (error instanceof GuestFault) return EFAULT
    throw error
  }
}
function numeric(
  options: GuestImportOptions,
  memory: GuestMemory,
  request: ThreadOperation,
  out: number,
  width: ResultWidth,
): number {
  memory.span(out, width)
  const result = options.lane.call(request)
  options.lane.check()
  if (result.kind === ThreadResultKind.ERROR) return result.errno
  if (width === ResultWidth.U64 && typeof result.value === "bigint") {
    memory.u64(out, result.value)
    return 0
  }
  if (typeof result.value !== "number") return EIO
  if (width === ResultWidth.U32) memory.u32(out, result.value)
  else memory.u64(out, bigint(result.value))
  return 0
}
function io(
  options: GuestImportOptions,
  memory: GuestMemory,
  kind: typeof ThreadOp.Read | typeof ThreadOp.Write,
  fd: number,
  iovs: number,
  count: number,
  out: number,
  position?: bigint,
): number {
  if (position !== undefined && (position < 0n || position > 9007199254740991n)) return EINVAL
  const spans = memory.iovecs(iovs, count)
  return numeric(
    options,
    memory,
    {
      kind,
      fd: fd >>> 0,
      spans,
      ...(position === undefined ? {} : { position: number(position) }),
    },
    out,
    ResultWidth.U32,
  )
}
function seekWhence(value: number): SeekWhence | undefined {
  if (value === 0) return SeekWhence.Set
  if (value === 1) return SeekWhence.Current
  if (value === 2) return SeekWhence.End
  return undefined
}
function seek(
  options: GuestImportOptions,
  memory: GuestMemory,
  fd: number,
  offset: bigint,
  whence: number,
  out: number,
): number {
  const selected = seekWhence(whence)
  if (!selected) return EINVAL
  const wireOffset =
    offset >= -9007199254740991n && offset <= 9007199254740991n ? number(offset) : offset
  return numeric(
    options,
    memory,
    { kind: ThreadOp.Seek, fd: fd >>> 0, offset: wireOffset, whence: selected },
    out,
    ResultWidth.U64,
  )
}
function stat(options: GuestImportOptions, memory: GuestMemory, fd: number, out: number): number {
  memory.span(out, Filestat.Bytes)
  const result = options.lane.call({ kind: ThreadOp.Stat, fd: fd >>> 0 })
  options.lane.check()
  if (result.kind === ThreadResultKind.ERROR) return result.errno
  const value = result.value
  if (typeof value !== "object" || value === null || "filetype" in value) return EIO
  memory.span(out, Filestat.Bytes)
  if ("stream" in value) writeFilestat(memory, out >>> 0, null, value.stream)
  else writeFilestat(memory, out >>> 0, value, value.inodeType)
  return 0
}
function fdstat(options: GuestImportOptions, memory: GuestMemory, fd: number, out: number): number {
  memory.span(out, Fdstat.Bytes)
  const result = options.lane.call({ kind: ThreadOp.FdStat, fd: fd >>> 0 })
  options.lane.check()
  if (result.kind === ThreadResultKind.ERROR) return result.errno
  if (typeof result.value !== "object" || result.value === null || !("filetype" in result.value))
    return EIO
  const target = memory.span(out, Fdstat.Bytes)
  typedArrayFill(target, 0)
  target[Fdstat.Filetype] = result.value.filetype
  target[Fdstat.Flags] = result.value.flags & 0xff
  target[Fdstat.Flags + 1] = result.value.flags >>> 8
  memory.u64((out >>> 0) + Fdstat.RightsBase, result.value.rightsBase)
  memory.u64((out >>> 0) + Fdstat.RightsInheriting, result.value.rightsInheriting)
  return 0
}
function clock(memory: GuestMemory, id: number, pointer: number): number {
  if (id !== 0 && id !== 1) return EINVAL
  memory.span(pointer, 8)
  memory.u64(pointer, bigint(floor((now() + (id === 0 ? origin : 0)) * 1_000_000)))
  return 0
}
function random(memory: GuestMemory, pointer: number, length: number): number {
  const size = length >>> 0
  memory.span(pointer, size)
  for (let at = 0; at < size; at += 65536) {
    const chunk = new Uint8ArrayConstructor(Math.min(65536, size - at))
    cryptoGetRandomValues(chunk)
    typedArraySet(memory.span((pointer >>> 0) + at, typedArrayLength(chunk)), chunk)
  }
  return 0
}
function wasiImports(options: GuestImportOptions): Record<string, GuestFunction> {
  const memory = new GuestMemory(options.memory)
  const args = strings(options.args)
  const env = environment(options.env)
  const run = (action: () => number) => guarded(options.lane, action)
  return {
    args_sizes_get: (count: number, size: number) =>
      run(() => stringSizes(memory, args, count, size)),
    args_get: (pointers: number, buffer: number) =>
      run(() => writeStrings(memory, args, pointers, buffer)),
    environ_sizes_get: (count: number, size: number) =>
      run(() => stringSizes(memory, env, count, size)),
    environ_get: (pointers: number, buffer: number) =>
      run(() => writeStrings(memory, env, pointers, buffer)),
    clock_time_get: (id: number, _precision: bigint, out: number) =>
      run(() => clock(memory, id, out)),
    random_get: (pointer: number, length: number) => run(() => random(memory, pointer, length)),
    sched_yield: () => run(() => 0),
    fd_read: (fd: number, iovs: number, count: number, out: number) =>
      run(() => io(options, memory, ThreadOp.Read, fd, iovs, count, out)),
    fd_write: (fd: number, iovs: number, count: number, out: number) =>
      run(() => io(options, memory, ThreadOp.Write, fd, iovs, count, out)),
    fd_pread: (fd: number, iovs: number, count: number, position: bigint, out: number) =>
      run(() => io(options, memory, ThreadOp.Read, fd, iovs, count, out, position)),
    fd_pwrite: (fd: number, iovs: number, count: number, position: bigint, out: number) =>
      run(() => io(options, memory, ThreadOp.Write, fd, iovs, count, out, position)),
    fd_seek: (fd: number, offset: bigint, whence: number, out: number) =>
      run(() => seek(options, memory, fd, offset, whence, out)),
    fd_tell: (fd: number, out: number) =>
      run(() =>
        numeric(options, memory, { kind: ThreadOp.Tell, fd: fd >>> 0 }, out, ResultWidth.U64),
      ),
    fd_fdstat_get: (fd: number, out: number) => run(() => fdstat(options, memory, fd, out)),
    fd_filestat_get: (fd: number, out: number) => run(() => stat(options, memory, fd, out)),
    fd_close: (fd: number) =>
      run(() => {
        const result = options.lane.call({ kind: ThreadOp.Close, fd: fd >>> 0 })
        return result.kind === ThreadResultKind.ERROR ? result.errno : 0
      }),
    proc_exit: (code: number) => guestProcExit(code, options.terminal),
  }
}
export function guestImports(
  module: WebAssembly.Module,
  options: GuestImportOptions,
): WebAssembly.Imports {
  const wasi = wasiImports(options)
  const spawn = (startArg: number): number => {
    const result = options.lane.call({ kind: ThreadOp.Spawn, startArg: startArg >>> 0 })
    if (result.kind === ThreadResultKind.ERROR) return -result.errno
    if (typeof result.value !== "number" || result.value <= 0 || result.value > 0x1fffffff)
      throw new Error("thread dispatcher did not create a valid TID")
    return result.value
  }
  const imports: WebAssembly.Imports = objectCreate(null)
  const entries = wasmModuleImports(module)
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    const namespace = (imports[entry.module] ??= objectCreate(null))
    namespace[entry.name] = importValue(entry, options, wasi, spawn)
  }
  return imports
}
function importValue(
  entry: WebAssembly.ModuleImportDescriptor,
  options: GuestImportOptions,
  wasi: Record<string, GuestFunction>,
  spawn: (startArg: number) => number,
): WebAssembly.ImportValue {
  if (
    entry.kind === WasmJsKind.Memory &&
    entry.module === WasmImportModule.Env &&
    entry.name === WASM_MEMORY_NAME
  )
    return options.memory
  if (entry.kind !== "function")
    throw new TypeError(`unsupported thread import ${entry.module}.${entry.name}`)
  if (entry.module === WasmImportModule.WasiPreview1 && objectHasOwn(wasi, entry.name))
    return wasi[entry.name]!
  if (entry.module === "wasi" && entry.name === "thread-spawn") return spawn
  if (entry.module === WasmImportModule.RuntimeProc && entry.name === RUNTIME_PROC_EXEC)
    return () => -58
  if (
    entry.module === WasmImportModule.RuntimeProc &&
    (entry.name === WasmForkImport.Begin || entry.name === WasmForkImport.Exit)
  )
    return () => -52
  if (entry.module === WasmImportModule.RuntimeProc && entry.name === WasmForkImport.Restore)
    return () => {
      throw new Error("fork_restore is unsupported on the thread route")
    }
  if (entry.module === WasmImportModule.RuntimeProc && objectHasOwn(options.interrupt, entry.name))
    return options.interrupt[entry.name]!
  throw new TypeError(`unsupported thread import ${entry.module}.${entry.name}`)
}
