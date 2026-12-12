import { expect, onTestFinished, setDefaultTimeout, test } from "bun:test"
import { createRuntime, type Runtime, type RuntimeOptions } from "../index.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { wasiCat } from "./fixtures/wasi-cat.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

// Each runtime starts a filesystem Worker. The first spawn also loads the process stack.
setDefaultTimeout(SUBPROCESS_TEST_MS)

function runtimeTest(
  title: string,
  body: (runtime: Runtime) => Promise<void>,
  options?: RuntimeOptions,
) {
  test(title, () => {
    const runtime = createRuntime(options)
    let finished = false
    // A timeout can leave the body suspended, so Bun owns teardown even then.
    onTestFinished(() => {
      finished = true
      return runtime.dispose()
    })
    return body(runtime).catch((error: unknown) => {
      // Only a body Bun already timed out can reject during teardown.
      if (!finished) throw error
    })
  })
}

const cat = defineProgramPackage({
  name: "cat",
  programs: [{ path: "/usr/bin/cat", aliases: ["/bin/cat"], source: async () => wasiCat() }],
})

runtimeTest(
  "the default runtime boots its filesystem and runs installed programs",
  async (runtime) => {
    await runtime.filesystem.ready()
    expect(runtime.filesystem.vfs.storage).toBe("memory")
    expect(runtime.filesystem.state.lockGrantedAt).toBeUndefined()
    await runtime.filesystem.writeFile("/hello", "héllo")
    expect(await runtime.filesystem.readText("/hello")).toBe("héllo")
    expect(await runtime.filesystem.readText("/missing")).toBeUndefined()
    const installation = await installPrograms(runtime, [cat])
    expect(runtime.programs.path).toEqual(["/usr/bin", "/bin"])
    const remove = runtime.registerProgram("/opt/bin/other", {
      command: { load: async () => async () => 0 },
    })
    expect(runtime.programs.path).toEqual(["/usr/bin", "/bin", "/opt/bin"])
    remove()
    const args = ["/hello"]
    const command = runtime.spawn("/bin/cat", args)
    args[0] = "/missing"
    const result = await command.result
    expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
    expect(new TextDecoder().decode(result.stdout.bytes)).toBe("héllo")
    expect((await runtime.run("/usr/bin/cat", ["/hello"])).exit).toEqual(result.exit)
    await installation.dispose()
    expect(runtime.programs.path).toEqual([])
  },
)

runtimeTest(
  "a command can be killed before process activation and cleanup runs with no routes",
  async (runtime) => {
    let stopped = 0
    const release = runtime.onDispose(() => {
      throw new Error("unregistered cleanup")
    })
    release()
    runtime.onDispose(async () => {
      await Promise.resolve()
      stopped++
    })
    const command = runtime.spawn("/never")
    expect(await command.kill()).toMatchObject({ exit: null, stopRequested: "kill" })
    await runtime.dispose()
    await runtime.dispose()
    expect(stopped).toBe(1)
  },
  {
    processHost() {
      throw Error("activated processes")
    },
  },
)

runtimeTest("canceling one filesystem readiness wait leaves others active", async (runtime) => {
  const controller = new AbortController()
  const cancelled = runtime.filesystem.ready(controller.signal)
  const ready = runtime.filesystem.ready()
  const reason = new Error("cancel readiness")
  controller.abort(reason)
  await expect(cancelled).rejects.toBe(reason)
  await ready
  expect(runtime.filesystem.state.status).toBe("ready")
})
