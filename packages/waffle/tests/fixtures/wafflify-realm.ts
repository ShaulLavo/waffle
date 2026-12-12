// Fresh realm: no earlier compilation can have resolved the optional store to null.
import assert from "node:assert/strict"
import { createWafflifyTestRuntime } from "../../runtime.js"
import { compileInterruptible, realmAdmittedStore } from "../../interrupt/loader-internal.js"
import { sha256Hex } from "../../interrupt/admitted-store.js"
import { defineProgramPackage, installPrograms } from "../../programs/index.js"
import { MemoryAdmittedStore } from "../interrupt-admitted-fixture.js"
import { smallGuest, guestBudget } from "../wafflify-launch-fixture.js"

const store = new MemoryAdmittedStore()
assert.equal(
  realmAdmittedStore(() => store),
  store,
)
assert.equal(
  realmAdmittedStore(() => {
    throw Error("second store factory")
  }),
  store,
)
const message = "shared queue\n"
const source = smallGuest(message)
const path = "/bin/shared"
const pkg = defineProgramPackage({
  name: "queue",
  programs: [{ path, source: async () => source }],
})
const bucket = await store.bucket()
await store.seed(await sha256Hex(source), source, "0".repeat(64))
let deleting = false
const release = Promise.withResolvers<void>()
const remove = bucket.delete.bind(bucket)
bucket.delete = async (key) => {
  deleting = true
  await release.promise
  return remove(key)
}
const write = bucket.put.bind(bucket)
let writes = 0
bucket.put = async (key, value) => {
  writes++
  return write(key, value)
}
async function launch(warm: boolean) {
  const runtime = createWafflifyTestRuntime({ sharedMemory: warm ? guestBudget : undefined })
  try {
    await installPrograms(runtime, [pkg])
    const result = await runtime.run(path)
    assert.deepEqual(result.exit, { kind: "exited", code: 0, status: 0 })
    assert.equal(new TextDecoder().decode(result.stdout.bytes), message)
  } finally {
    await runtime.dispose()
  }
}

try {
  await compileInterruptible(source)
  assert.equal(deleting, true)
  await launch(false)
  assert.equal(store.evictions, 1)
  assert.equal(store.puts, 2)
  assert.equal(writes, 0)
} finally {
  release.resolve()
  await store.stored
}
assert.equal(writes, 2)
assert.equal((await bucket.keys()).length, 2)
await launch(true)
assert.equal(store.hits, 2) // Damaged TS entry and verified Rust entry.
assert.equal(store.puts, 2)
