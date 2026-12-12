import { InterruptProfile, type InterruptRewriteProfile } from "../core/interrupt-profile.js"
import { withWafflifyMemory, type WafflifyReservations } from "../memory/wafflify.js"
import { parsePreparedReceipt, type PreparedReceipt } from "./prepared.js"

interface Driver extends WebAssembly.Exports {
  readonly memory: WebAssembly.Memory
  allocate(length: number): number
  process(supervised: boolean): number
  output(): number
  output_len(): number
  message(): number
  message_len(): number
}

export interface WafflifyResult {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly receipt: PreparedReceipt
}

export interface WafflifyPage {
  readonly reservations: WafflifyReservations
  readonly url?: URL
}

const REFUSED = 0
const decoder = new TextDecoder("utf-8", { fatal: true })

function processModule(
  module: WebAssembly.Module,
  source: Uint8Array,
  profile: InterruptRewriteProfile,
): WafflifyResult {
  const driver = new WebAssembly.Instance(module).exports as Driver
  const offset = driver.allocate(source.byteLength)
  if (offset === REFUSED)
    throw new WebAssembly.CompileError("Wafflify input exceeds the size limit")
  new Uint8Array(driver.memory.buffer, offset, source.byteLength).set(source)
  const success = driver.process(profile === InterruptProfile.Supervised)
  // Both calls can grow memory and detach the old buffer. No view escapes this invocation.
  const buffer = driver.memory.buffer
  const message = decoder.decode(new Uint8Array(buffer, driver.message(), driver.message_len()))
  if (!success) throw new WebAssembly.CompileError(message)
  return {
    bytes: new Uint8Array(buffer, driver.output(), driver.output_len()).slice(),
    receipt: parsePreparedReceipt(JSON.parse(message)),
  }
}

async function compile(url: URL): Promise<WebAssembly.Module> {
  if (url.protocol !== "file:") return WebAssembly.compileStreaming(fetch(url))
  const adapter = "node:fs/promises"
  const files: { readFile(url: URL): Promise<Uint8Array<ArrayBuffer>> } = await import(adapter)
  return WebAssembly.compile(await files.readFile(url))
}

/** Explicit standalone build tool. A page supplies its own ledger before running the tool. */
export async function loadWafflify(url = new URL("./wafflify.wasm", import.meta.url)) {
  const module = await compile(url)
  return (source: Uint8Array, profile: InterruptRewriteProfile) =>
    processModule(module, source, profile)
}

/** One compilation per cache. A transient load failure leaves the next request free to retry. */
export function pageWafflify({ reservations, url }: WafflifyPage) {
  let loaded: ReturnType<typeof loadWafflify> | undefined
  return async (source: Uint8Array, profile: InterruptRewriteProfile) => {
    loaded ??= loadWafflify(url).catch((error) => {
      loaded = undefined
      throw error
    })
    const process = await loaded
    return withWafflifyMemory(reservations, () => process(source, profile))
  }
}
