import { fileURLToPath } from "node:url"
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { pages } from "../memory/reservations.js"
import { inspectThreadSource } from "../memory/declarations.js"
import { guestModule, wait32 } from "./threads-guest-module.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { runThreadsRuntime } from "./threads-runtime-browser.js"
import {
  runtimeThreadCases,
  runtimeThreadRegressions,
  stockThreadCase,
  type BrowserRuntimeThreadCase,
} from "./threads-runtime-cases.js"

useGlobalWorkerRestore(afterEach)

setDefaultTimeout(SUBPROCESS_TEST_MS)

const source = () =>
  guestModule({
    imports: [{ module: "wasi", name: "thread-spawn", params: [0x7f] }],
    initial: wait32(0),
  })
test("source declaration chooses native initial size and one compatible full ceiling", () => {
  expect(inspectThreadSource(source())).toEqual({
    initialPages: pages(2),
    actualMaximumPages: pages(512),
    sourceMaximumPages: pages(512),
  })
  expect(inspectThreadSource(guestModule())).toBeUndefined()
  expect(() =>
    inspectThreadSource(
      guestModule({ imports: [{ module: "wasi", name: "thread-spawn", params: [0x7e] }] }),
    ),
  ).toThrow("signature")
})

// The generated cases need no producer artifact; the browser runner runs them with the stock
// fixtures in every engine. Each run checks its own outcome, stdout, Workers and backing.
const generated = Array.from<BrowserRuntimeThreadCase>(runtimeThreadCases)
  .concat(runtimeThreadRegressions)
  .filter((selected) => !stockThreadCase(selected))
for (const selected of generated)
  test(`a threaded ${selected} program runs on the default launcher and retires its backing`, async () => {
    const report = await runThreadsRuntime(selected, true)
    expect(report.stopped).toBe(report.workers)
    expect(report.sharedGuests).toHaveLength(1)
  })

test("a failed page control ends its run with the control's error and leaves no rejection behind", async () => {
  // The program blocks until it is killed, so the run disposes while the kill is still pending.
  const failed = async (): Promise<never> => {
    throw new Error("control failed")
  }
  await expect(runThreadsRuntime("wait32", true, undefined, failed)).rejects.toThrow(
    "control failed",
  )
})

test("Runtime browser runner refuses a missing opt-in artifact without compiling one", async () => {
  const child = Bun.spawn(
    [
      "bun",
      fileURLToPath(new URL("./threads-runtime-browser-runner.ts", import.meta.url)),
      "chromium",
    ],
    { env: { ...process.env, THREAD_FIXTURE_DIR: "" }, stdout: "pipe", stderr: "pipe" },
  )
  try {
    const errors = await new Response(child.stderr).text()
    await new Response(child.stdout).text()
    expect(await child.exited).not.toBe(0)
    expect(errors).toContain("set THREAD_FIXTURE_DIR")
  } finally {
    child.kill()
    await child.exited
  }
})
