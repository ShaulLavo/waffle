import {
  sha256Hex,
  type AdmittedEntry,
  type AdmittedModuleStore,
} from "../interrupt/admitted-store.js"
import { assembleWasmModule, I32, i32Const, uleb, wasmName } from "./fixtures/n1-wasm-programs.js"

export const emptyWasm = () => new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])
export const tickWasm = () =>
  new Uint8Array(
    Array.from(emptyWasm()).concat([
      1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0, 7, 8, 1, 4, 116, 105, 99, 107, 0, 0, 10, 4, 1, 2, 0, 0x0b,
    ]),
  )

/** Where the admitted-cache browser harness serves its program, and the line the program writes. */
export const ADMITTED_PROGRAM_PATH = "/program.wasm"
export const ADMITTED_PROGRAM_TEXT = "admitted program ran\n"

const I32_STORE = [0x36, 2, 0]
const CALL = 0x10
const DROP = 0x1a
const END = 0x0b
const IOVEC = 0
const TEXT = 16

/** A WASI Preview1 program that writes `text` to stdout once and returns. */
export function greetingWasm(text: string): Uint8Array<ArrayBuffer> {
  const bytes = Array.from(new TextEncoder().encode(text))
  const fdWrite = 0
  const body = [0x00]
    .concat(i32Const(IOVEC), i32Const(TEXT), I32_STORE)
    .concat(i32Const(IOVEC + 4), i32Const(bytes.length), I32_STORE)
    .concat(i32Const(1), i32Const(IOVEC), i32Const(1), i32Const(IOVEC + 8))
    .concat([CALL, fdWrite, DROP, END])
  return assembleWasmModule({
    types: [
      [0x60, 4, I32, I32, I32, I32, 1, I32],
      [0x60, 0, 0],
    ],
    imports: [wasmName("wasi_snapshot_preview1").concat(wasmName("fd_write"), [0x00, 0])],
    startTypeIndex: 1,
    startFuncIndex: 1,
    body,
    dataSegments: [[0x00].concat(i32Const(TEXT), [END], uleb(bytes.length), bytes)],
  })
}

export class MemoryAdmittedStore implements AdmittedModuleStore {
  readonly entries = new Map<string, { bytes: Uint8Array<ArrayBuffer>; digest: string }>()
  opens = 0
  puts = 0
  evictions = 0
  stored: Promise<void> = Promise.resolve()

  async open(hash: string): Promise<AdmittedEntry | undefined> {
    this.opens++
    const entry = this.entries.get(hash)
    if (!entry) return undefined
    return {
      response: new Response(entry.bytes, { headers: { "content-type": "application/wasm" } }),
      admittedSha256: entry.digest,
    }
  }

  put(hash: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    this.puts++
    this.stored = sha256Hex(bytes).then((digest) => {
      this.entries.set(hash, { bytes, digest })
    })
    return this.stored
  }

  async evict(hash: string): Promise<void> {
    this.evictions++
    this.entries.delete(hash)
  }
}
