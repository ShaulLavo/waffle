import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { expect, test, setDefaultTimeout, onTestFinished } from "bun:test"
import * as api from "../index.js"
import * as testing from "../testing/interrupt.js"
import { createWafflifyTestRuntime, type RuntimeOptions } from "../runtime.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { loadWafflify } from "../interrupt/wafflify.js"
import { bytes as reservedBytes } from "../memory/platform.js"
import { WAFFLIFY_MAXIMUM_BYTES } from "../memory/wafflify-limits.js"
import { guestBudget, launchArm, refusedColdTool, smallGuest } from "./wafflify-launch-fixture.js"
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.js"

setDefaultTimeout(SUBPROCESS_TEST_MS)

test("only the private runtime entry selects Wafflify", async () => {
  expect("createWafflifyTestRuntime" in api).toBe(false)
  expect("createWafflifyTestRuntime" in testing).toBe(false)
  expect("realmAdmittedStore" in testing).toBe(false)
  expect("realmAdmittedStore" in api).toBe(false)
  const options: RuntimeOptions & { readonly wafflify: never } = {
    sharedMemory: guestBudget,
    get wafflify(): never {
      throw Error("read an undocumented runtime option")
    },
  }
  const runtime = api.createRuntime(options)
  onTestFinished(() => runtime.dispose())
  const path = "/bin/default"
  await installPrograms(runtime, [
    defineProgramPackage({
      name: "default",
      programs: [{ path, source: async () => smallGuest("ts\n") }],
    }),
  ])
  expect((await runtime.run(path)).exit?.code).toBe(0)
})

test("a runtime's tool budget cannot leak into a later runtime", async () => {
  expect(await refusedColdTool()).toBe(reservedBytes(WAFFLIFY_MAXIMUM_BYTES))
  expect((await launchArm(true, true)).budget).toBeNull()
  expect(await refusedColdTool()).toBe(reservedBytes(WAFFLIFY_MAXIMUM_BYTES))
  expect((await launchArm(false, false)).budget).not.toBeNull()
})

test("registered aliases and VFS revisions share only matching source bytes", async () => {
  const runtime = createWafflifyTestRuntime()
  onTestFinished(() => runtime.dispose())
  const bytes = smallGuest("first\n")
  const path = "/bin/registered"
  const alias = "/bin/alias"
  const raw = "/raw"
  let reads = 0
  performance.clearMeasures()
  await installPrograms(runtime, [
    defineProgramPackage({
      name: "aliases",
      programs: [
        {
          path,
          aliases: [alias],
          source: async () => {
            reads++
            return bytes
          },
        },
      ],
    }),
  ])
  const output = async (name: string) => {
    const result = await runtime.run(name)
    expect(result.exit?.code).toBe(0)
    return new TextDecoder().decode(result.stdout.bytes)
  }
  const admissions = () => performance.getEntriesByName("waffle:program:admit")
  expect(reads).toBe(0)
  expect(admissions()).toHaveLength(0)
  expect(await output(alias)).toBe("first\n")
  expect(await output(path)).toBe("first\n")
  expect(reads).toBe(1)
  await runtime.filesystem.writeFile(raw, bytes, { mode: 0o755 })
  expect(await output(raw)).toBe("first\n")
  expect(admissions()).toHaveLength(1)
  await runtime.filesystem.writeFile(raw, smallGuest("second\n"), { mode: 0o755 })
  expect(await output(raw)).toBe("second\n")
  expect(admissions()).toHaveLength(2)
})

test("prepared commands launch through the selected runtime with no tool budget", async () => {
  const processModule = await loadWafflify()
  const { bytes, receipt } = processModule(smallGuest("prepared\n"), InterruptProfile.Ordinary)
  const runtime = createWafflifyTestRuntime({ sharedMemory: guestBudget })
  onTestFinished(() => runtime.dispose())
  const path = "/bin/prepared"
  await installPrograms(runtime, [
    defineProgramPackage({
      name: "prepared",
      programs: [{ path, source: async () => bytes, prepared: receipt }],
    }),
  ])
  performance.clearMeasures()
  const result = await runtime.run(path)
  expect(result.exit?.code).toBe(0)
  expect(new TextDecoder().decode(result.stdout.bytes)).toBe("prepared\n")
  expect(performance.getEntriesByName("waffle:program:admit")).toHaveLength(0)
  expect(performance.getEntriesByName("waffle:program:store-open")).toHaveLength(0)
})

test("the default repair and a selected runtime share a single store queue", () => {
  const fixture = fileURLToPath(new URL("./fixtures/wafflify-realm.ts", import.meta.url))
  execFileSync(process.execPath, [fixture], { timeout: CHILD_LIMIT_MS, stdio: "pipe" })
})
