import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { ContinuationAbi } from "../interrupt/continuation-abi.js"
import { defaultLauncherAbiSummary } from "../core/wasi/preview1-abi-summary.js"
import {
  ADMITTED_DIGEST_HEADER,
  ADMITTED_STORE_LIMITS,
  RECEIPT_HEADER,
  RECEIPT_DIGEST_HEADER,
  admittedKey,
  sha256Hex,
  storedReceipt,
} from "../interrupt/admitted-store.js"
import { InterruptModuleCache, admittedModuleDiagnostics } from "../interrupt/loader.js"
import { WAFFLIFY_REVISION, type PreparedReceipt } from "../interrupt/prepared.js"
import { loadWafflify } from "../interrupt/wafflify.js"
import { moduleMemoryDeclarations } from "../memory/declarations.js"
import { interruptLoopFixture } from "./fixtures/interrupt-browser-loops.js"
import { interruptWaitFixture } from "./fixtures/interrupt-wait-wasm.js"
import {
  MemoryAdmittedStore,
  admittedOrigin,
  ordinarySource,
  tickWasm,
} from "./interrupt-admitted-fixture.js"
import { WafflifyCacheFixture } from "./wafflify-cache-fixture.js"

const ordinary = InterruptProfile.Ordinary
const supervised = InterruptProfile.Supervised
let store: MemoryAdmittedStore
let driver: WafflifyCacheFixture

beforeEach(() => {
  store = new MemoryAdmittedStore()
  driver = new WafflifyCacheFixture(store)
})
afterEach(async () => {
  await store.stored
  const reserved = driver.reservations.snapshot().reservedBytes
  driver.reservations.dispose()
  expect(reserved).toBe(0)
})

async function prime() {
  const bytes = tickWasm()
  const source = { ...ordinarySource(await sha256Hex(bytes)), wafflify: true }
  await driver.cache().compile(bytes)
  await store.stored
  const bucket = await store.bucket()
  const key = admittedKey(admittedOrigin, source)
  const response = (await bucket.match(key))!
  const receipt = await storedReceipt(response)
  const body = new Uint8Array(await response.arrayBuffer())
  return { source, bucket, key, receipt, body, headers: response.headers }
}

test("the packaged driver shares one producer, then a new cache streams without a tool reservation", async () => {
  const cache = driver.cache()
  const input = tickWasm()
  const [a, b] = await Promise.all([cache.compile(input), cache.compile(input.slice())])
  expect(a).toBe(b)
  expect(await cache.compile(input)).toBe(a)
  await store.stored
  expect([store.opens, store.puts, driver.calls]).toEqual([1, 1, 1])
  const streams = spyOn(WebAssembly, "compileStreaming")
  try {
    const hit = await driver.cache().compile(input)
    expect(hit).not.toBe(a)
    expect(defaultLauncherAbiSummary(hit)).toBeDefined()
    expect(defaultLauncherAbiSummary(hit)).toEqual(defaultLauncherAbiSummary(a))
    expect(streams).toHaveBeenCalledTimes(1)
  } finally {
    streams.mockRestore()
  }
  expect([store.hits, store.puts, driver.calls]).toEqual([1, 1, 1])
})

test("same source and profile in either backend occupy distinct paths in one bucket", async () => {
  const bytes = interruptLoopFixture()
  const hash = await sha256Hex(bytes)
  const ts = new InterruptModuleCache(4, store)
  const rust = driver.cache()
  await Promise.all([ts.compile(bytes), rust.compile(bytes), rust.compile(bytes, supervised)])
  await store.stored
  const plain = ordinarySource(hash)
  const key = admittedKey(admittedOrigin, { ...plain, wafflify: true })
  expect(key).toEndWith(`/wafflify-r${WAFFLIFY_REVISION}/${hash}.wasm`)
  const cache = await store.bucket()
  expect((await cache.keys()).map((r) => r.url).toSorted()).toEqual(
    [admittedKey(admittedOrigin, plain), key].toSorted(),
  )
  const old = key.replace(`wafflify-r${WAFFLIFY_REVISION}`, `wafflify-r${WAFFLIFY_REVISION - 1}`)
  await cache.put(old, (await cache.match(key))!)
  await cache.delete(key)
  const fresh = driver.cache()
  const thread = await fresh.compile(bytes, supervised)
  expect(moduleMemoryDeclarations(thread)).toEqual(
    moduleMemoryDeclarations(await rust.compile(bytes, supervised)),
  )
  expect(driver.calls).toBe(2)
  await fresh.compile(bytes)
  expect(driver.calls).toBe(3)
  expect(store.evictions).toBe(0)
  await expect(fresh.compile(interruptWaitFixture())).rejects.toThrow("atomic.wait")
  await fresh.compile(interruptWaitFixture(), supervised)
  expect(driver.calls).toBe(5)
})

test("diagnostic reload rejects a damaged symbol map and creates a fresh nonce", async () => {
  const { bucket, key, headers, body, receipt } = await prime()
  const shifted = receipt.functions.map(([output, source, count]) => [output, source + 1, count])
  const edited = JSON.stringify({ ...receipt, functions: shifted })
  headers.set(RECEIPT_HEADER, edited)
  await bucket.put(key, new Response(body, { headers }))
  const options = { symbolDiagnostics: true }
  const repaired = await driver.cache().compile(tickWasm(), ordinary, options)
  expect(store.evictions).toBe(1)
  await store.stored
  const restored = (await bucket.match(key))!
  expect(await storedReceipt(restored)).toEqual(receipt)
  expect(
    WebAssembly.Module.customSections(
      await WebAssembly.compile(await restored.arrayBuffer()),
      "name",
    ),
  ).toHaveLength(0)
  const hit = await driver.cache().compile(tickWasm(), ordinary, options)
  const facts = admittedModuleDiagnostics(hit)!
  expect(facts.nonce).not.toBe(admittedModuleDiagnostics(repaired)!.nonce)
  expect(facts.functions).toEqual(receipt.functions)
  expect(facts.sourceSha256).toBe(receipt.source.sha256)
  expect(facts.admittedSha256).toBe(receipt.output.sha256)
  expect(driver.calls).toBe(2)
})

test("supervised diagnostic reload preserves the receipt's exact function runs", async () => {
  const source = interruptWaitFixture({ width: 8, start: true })
  const process = await loadWafflify()
  const { bytes, receipt } = process(source, supervised)
  // Split the same five definitions into two equivalent runs. Reconstructing
  // a constant shift from the imports would lose this distinction.
  expect(receipt.functions).toEqual([[4, 1, 5]])
  const functions = [
    [4, 1, 2],
    [6, 3, 3],
  ] as const
  await store.put({ hash: receipt.source.sha256, profile: supervised, wafflify: true }, bytes, {
    ...receipt,
    functions,
  })
  const saved = await driver.cache().compile(source, supervised, { symbolDiagnostics: true })
  expect(admittedModuleDiagnostics(saved)!.functions).toEqual(functions)
  expect(driver.calls).toBe(0)
})

const damage: Record<string, (receipt: PreparedReceipt) => unknown> = {
  revision: (r) => ({ ...r, revision: r.revision - 1 }),
  hash: (r) => ({ ...r, source: { ...r.source, sha256: r.output.sha256 } }),
  length: (r) => ({ ...r, source: { ...r.source, bytes: r.source.bytes + 1 } }),
  profile: (r) => ({ ...r, profile: supervised }),
  fork: (r) => ({ ...r, fork: ContinuationAbi.fork_profile }),
  output: (r) => ({ ...r, output: { ...r.output, sha256: r.source.sha256 } }),
  outputLength: (r) => ({ ...r, output: { ...r.output, bytes: r.output.bytes + 1 } }),
}
for (const [field, edit] of Object.entries(damage)) {
  test(`a stored receipt with a valid checksum but wrong ${field} is evicted and repaired`, async () => {
    const { bucket, key, headers, body, receipt } = await prime()
    const text = JSON.stringify(edit(receipt))
    headers.set(RECEIPT_HEADER, text)
    headers.set(RECEIPT_DIGEST_HEADER, await sha256Hex(new TextEncoder().encode(text)))
    await bucket.put(key, new Response(body, { headers }))
    await driver.cache().compile(tickWasm())
    await store.stored
    expect(await storedReceipt((await bucket.match(key))!)).toEqual(receipt)
    expect([driver.calls, store.evictions, store.puts]).toEqual([2, 1, 2])
  })
}

test("a missing receipt, mismatched length or digest cannot satisfy a Rust hit", async () => {
  const { bucket, key, headers, body } = await prime()
  for (const [name, value] of [
    [RECEIPT_HEADER, ""],
    [RECEIPT_DIGEST_HEADER, ""],
    ["content-length", "1"],
    [ADMITTED_DIGEST_HEADER, "0".repeat(64)],
  ] as const) {
    const copy = new Headers(headers)
    if (value) copy.set(name, value)
    else copy.delete(name)
    await bucket.put(key, new Response(body, { headers: copy }))
    await driver.cache().compile(tickWasm())
    await store.stored
  }
  expect([driver.calls, store.evictions]).toEqual([5, 4])
})

test("VFS non-reusable revisions reread the source but still reuse only the matching digest", async () => {
  const source = tickWasm()
  await prime()
  const cache = driver.cache()
  let reads = 0
  const read = async () => (++reads === 1 ? source : interruptLoopFixture())
  const compile = () =>
    cache.compileRevision("vfs", source.length, read, () => ordinary, { reusable: false })
  await compile()
  await compile()
  expect(reads).toBe(2)
  expect(cache.revisionIndexSize).toBe(0)
  expect([store.hits, driver.calls]).toEqual([1, 2])
})

test("explicit receipts bypass storage and a bad package cannot borrow a compiled hit", async () => {
  const { receipt, body } = await prime()
  const cache = driver.cache()
  await cache.compile(body, ordinary, { prepared: receipt })
  await expect(
    cache.compile(body, ordinary, { prepared: { ...receipt, revision: receipt.revision - 1 } }),
  ).rejects.toThrow("Rebuild")
  expect([store.opens, store.puts, driver.calls]).toEqual([1, 1, 1])
})

test("matching checksums cannot turn a raw module into a Wafflify store hit", async () => {
  const { source, receipt } = await prime()
  const raw = tickWasm()
  await store.put(source, raw, { ...receipt, output: receipt.source })
  await driver.cache().compile(raw)
  expect([store.evictions, driver.calls]).toEqual([1, 2])
})

test("a rejected receipt write leaves the compiled module usable and a new cache can retry", async () => {
  const bucket = await store.bucket()
  const write = spyOn(bucket, "put").mockRejectedValueOnce(
    new DOMException("full", "QuotaExceededError"),
  )
  try {
    const cache = driver.cache()
    const first = await cache.compile(tickWasm())
    await store.stored
    expect(await cache.compile(tickWasm())).toBe(first)
    expect(await bucket.keys()).toHaveLength(0)
    await driver.cache().compile(tickWasm())
    await store.stored
    expect(await bucket.keys()).toHaveLength(1)
    expect(driver.calls).toBe(2)
  } finally {
    write.mockRestore()
  }
})

test("TS and Wafflify writes wait behind eviction and share FIFO capacity", async () => {
  const limits = { ...ADMITTED_STORE_LIMITS, maxEntries: 1 }
  const shared = new MemoryAdmittedStore(limits)
  const bucket = await shared.bucket()
  const hold = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const remove = bucket.delete.bind(bucket)
  const deleting = spyOn(bucket, "delete").mockImplementationOnce(async (request) => {
    entered.resolve()
    await hold.promise
    return remove(request)
  })
  const writing = spyOn(bucket, "put")
  const plain = ordinarySource(await sha256Hex(tickWasm()))
  const ts = new InterruptModuleCache(4, shared)
  const rust = new InterruptModuleCache(
    4,
    shared,
    {},
    { wafflify: { reservations: driver.reservations } },
  )
  const eviction = shared.evict(plain)
  try {
    await entered.promise
    await ts.compile(tickWasm())
    await rust.compile(tickWasm())
    expect(shared.puts).toBe(2)
    expect(writing).toHaveBeenCalledTimes(0)
    hold.resolve()
    await shared.stored
    expect(writing).toHaveBeenCalledTimes(2)
    expect(await shared.open(plain)).toBeUndefined()
    expect(await shared.open({ ...plain, wafflify: true })).toBeDefined()
  } finally {
    hold.resolve()
    await Promise.all([eviction, shared.stored])
    writing.mockRestore()
    deleting.mockRestore()
  }
})
