import {
  ADMITTED_CACHE_PREFIX,
  ADMITTED_DIGEST_HEADER,
  admittedKey,
  interruptTransformId,
  CacheStorageAdmittedStore,
  ADMITTED_STORE_LIMITS,
  type AdmittedSource,
} from "../interrupt/admitted-store.js"
import type { PreparedReceipt } from "../interrupt/prepared.js"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { MemoryCacheStorage } from "./interrupt-cache-storage-fixture.js"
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

/** A WASI Preview1 program that writes `text` once, then returns or spins until interrupted. */
export function greetingWasm(
  text: string,
  options: { fixedMemory?: boolean; spin?: boolean } = {},
): Uint8Array<ArrayBuffer> {
  const bytes = Array.from(new TextEncoder().encode(text))
  const fdWrite = 0
  const body = [0x00]
    .concat(i32Const(IOVEC), i32Const(TEXT), I32_STORE)
    .concat(i32Const(IOVEC + 4), i32Const(bytes.length), I32_STORE)
    .concat(i32Const(1), i32Const(IOVEC), i32Const(1), i32Const(IOVEC + 8))
    .concat([CALL, fdWrite, DROP])
  // A pure CPU backedge after the guest has signaled readiness.
  if (options.spin) body.push(0x03, 0x40, 0x0c, 0, END)
  body.push(END)
  return assembleWasmModule({
    fixedMemory: options.fixedMemory,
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

export function ordinarySource(hash: string): AdmittedSource {
  return { hash, profile: InterruptProfile.Ordinary }
}

export const admittedOrigin = "https://example.test"

/** Run real persistence and repair on the in-memory Cache Storage double. */
export class MemoryAdmittedStore extends CacheStorageAdmittedStore {
  opens = 0
  hits = 0
  puts = 0
  evictions = 0
  stored: Promise<void> = Promise.resolve()

  readonly backing: MemoryCacheStorage

  constructor(
    private readonly bounds: ConstructorParameters<
      typeof CacheStorageAdmittedStore
    >[2] = ADMITTED_STORE_LIMITS,
  ) {
    const backing = new MemoryCacheStorage()
    super(backing, admittedOrigin, bounds)
    this.backing = backing
  }

  override async open(source: AdmittedSource) {
    this.opens++
    const entry = await super.open(source)
    if (entry) this.hits++
    return entry
  }

  override put(source: AdmittedSource, bytes: Uint8Array<ArrayBuffer>, receipt?: PreparedReceipt) {
    this.puts++
    this.stored = super.put(source, bytes, receipt)
    return this.stored
  }

  override evict(source: AdmittedSource) {
    this.evictions++
    return super.evict(source)
  }

  bucket() {
    return this.backing.open(ADMITTED_CACHE_PREFIX + interruptTransformId(this.bounds))
  }

  async seed(hash: string, bytes: Uint8Array<ArrayBuffer>, digest: string) {
    const cache = await this.bucket()
    await cache.put(
      admittedKey(admittedOrigin, ordinarySource(hash)),
      new Response(bytes, {
        headers: {
          "content-type": "application/wasm",
          "content-length": String(bytes.length),
          [ADMITTED_DIGEST_HEADER]: digest,
        },
      }),
    )
  }
}
