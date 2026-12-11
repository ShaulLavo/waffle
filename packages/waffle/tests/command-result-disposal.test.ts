import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { createRuntime, type Runtime } from "../index.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { wasiCat } from "./fixtures/wasi-cat.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

/** How long the test watches for an unhandled rejection after the runtime is disposed. */
const WATCH_MS = 1000

const unhandled: unknown[] = []
const record = (reason: unknown) => void unhandled.push(reason)
afterEach(() => {
  process.off("unhandledRejection", record)
  unhandled.length = 0
})

async function catRuntime(): Promise<Runtime> {
  const runtime = createRuntime({ filesystem: { storage: "memory" } })
  await runtime.filesystem.writeFile("/hello", "disposed")
  const program = { path: "/bin/cat", source: async () => wasiCat() } as never
  await installPrograms(runtime, [defineProgramPackage({ name: "cat", programs: [program] })])
  return runtime
}

test("disposing the runtime under a command whose result nobody reads rejects nothing unhandled", async () => {
  process.on("unhandledRejection", record)
  const runtime = await catRuntime()
  runtime.spawn("/bin/cat", ["/hello"])
  const awaited = runtime.spawn("/bin/cat", ["/hello"])
  await runtime.dispose()
  const deadline = performance.now() + WATCH_MS
  while (unhandled.length === 0 && performance.now() < deadline) await Bun.sleep(10)
  expect(unhandled).toEqual([])
  // A caller that awaits the result still learns of the disposal.
  await expect(awaited.result).rejects.toThrow(/disposed/)
})
