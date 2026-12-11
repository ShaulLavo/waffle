// The function imports a module declares, read from its import section without compiling it. The
// preparation validator checks the instrumentation imports this way, on bytes of any backing.
import assert from "node:assert/strict"

type WasmFormat = typeof import("../packages/waffle/memory/wasm-format.ts")

export interface WasmFunctionImport {
  readonly module: string
  readonly name: string
}

/** The magic number and version that open every module. */
const WASM_PREAMBLE_BYTES = 8
const LEB_PAYLOAD_BITS = 7
const LEB_PAYLOAD = 0x7f
const LEB_CONTINUES = 0x80
/** A 64-bit value spans at most ten LEB128 bytes. */
const LEB_MAX_SHIFT = 63
/** The limits flag bit that says a maximum follows the minimum. */
const LIMITS_HAS_MAXIMUM = 1

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

class Cursor {
  offset: number
  readonly bytes: Uint8Array
  constructor(bytes: Uint8Array, offset = 0) {
    this.bytes = bytes
    this.offset = offset
  }
  get done(): boolean {
    return this.offset === this.bytes.length
  }
  byte(): number {
    const value = this.bytes[this.offset++]
    assert.ok(value !== undefined, "Truncated WebAssembly module")
    return value
  }
  /** An unsigned or signed LEB128 value; only the non-negative values read below are exact. */
  leb(): number {
    let value = 0
    for (let shift = 0; shift <= LEB_MAX_SHIFT; shift += LEB_PAYLOAD_BITS) {
      const byte = this.byte()
      value += (byte & LEB_PAYLOAD) * 2 ** shift
      if (!(byte & LEB_CONTINUES)) return value
    }
    assert.fail("Invalid WebAssembly LEB128 value")
  }
  take(length: number): Uint8Array {
    assert.ok(length <= this.bytes.length - this.offset, "Truncated WebAssembly module")
    const start = this.offset
    this.offset += length
    return this.bytes.subarray(start, this.offset)
  }
  text(): string {
    return decoder.decode(this.take(this.leb()))
  }
}

function skipValueType(cursor: Cursor, format: WasmFormat): void {
  const type = cursor.byte()
  if (type === format.WasmValType.Ref || type === format.WasmValType.RefNull) cursor.leb()
}

function skipLimits(cursor: Cursor): void {
  const flags = cursor.leb()
  cursor.leb()
  if (flags & LIMITS_HAS_MAXIMUM) cursor.leb()
}

function skipDescriptor(cursor: Cursor, kind: number, format: WasmFormat): void {
  const { WasmImportKind } = format
  switch (kind) {
    case WasmImportKind.Function:
      cursor.leb()
      return
    case WasmImportKind.Table:
      skipValueType(cursor, format)
      skipLimits(cursor)
      return
    case WasmImportKind.Memory:
      skipLimits(cursor)
      return
    case WasmImportKind.Global:
      skipValueType(cursor, format)
      cursor.byte()
      return
    case WasmImportKind.Tag:
      cursor.byte()
      cursor.leb()
      return
    default:
      assert.fail(`Unknown WebAssembly import kind ${kind}`)
  }
}

function importSection(section: Cursor, format: WasmFormat): readonly WasmFunctionImport[] {
  const imports: WasmFunctionImport[] = []
  for (let remaining = section.leb(); remaining > 0; remaining--) {
    const module = section.text()
    const name = section.text()
    const kind = section.byte()
    if (kind === format.WasmImportKind.Function) imports.push({ module, name })
    skipDescriptor(section, kind, format)
  }
  assert.ok(section.done, "Trailing WebAssembly import section bytes")
  return imports
}

/** Every function import, in declaration order; none when the module has no import section. */
export function wasmFunctionImports(
  bytes: Uint8Array,
  format: WasmFormat,
): readonly WasmFunctionImport[] {
  const module = new Cursor(bytes, WASM_PREAMBLE_BYTES)
  while (!module.done) {
    const id = module.byte()
    const body = new Cursor(module.take(module.leb()))
    if (id === format.WasmSection.Import) return importSection(body, format)
  }
  return []
}
