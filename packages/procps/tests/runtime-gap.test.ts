import { expect, test } from "bun:test"
import { createRuntime } from "../../waffle/runtime.ts"
import { ExecutableRegistry } from "../../waffle/proc/registry.ts"
import { checkedSignal } from "../../waffle/proc/types.ts"
import { ownedSupervisor } from "../../waffle/tests/support/owned-supervisor.ts"
import { processRows } from "../src/index.ts"

// These controls distinguish incomplete Wasm definitions from the supported command contract.
test("real Runtime rejects incomplete Wasm definitions but accepts unloaded host commands", async () => {
  const runtime = createRuntime({
    workers: { fs: new URL("../../waffle/browser/fs-worker.ts", import.meta.url) },
    filesystem: {
      storage: "memory",
    },
  })
  let launched = 0
  let loaded = 0
  try {
    runtime.registerAdapter("procps-gap-control", () => {
      launched++
      throw new Error("incomplete Wasm definitions must not reach this launcher")
    })
    await runtime.filesystem.mkdirp("/usr/bin")
    await runtime.filesystem.writeFile("/usr/bin/ps", "procps registration control\n", {
      mode: 0o755,
    })
    expect(() =>
      Reflect.apply(runtime.registerProgram, runtime, [
        "/usr/bin/ps",
        { adapter: "procps-gap-control" },
      ]),
    ).toThrow("Compiled modules require cooperative: true")
    expect(() =>
      Reflect.apply(runtime.registerProgram, runtime, [
        "/usr/bin/ps",
        { adapter: "procps-gap-control", cooperative: true },
      ]),
    ).toThrow("Program module must provide a compiled WebAssembly.Module")
    // Neither refused definition registered the path: under the runtime's byte-backed program
    // policy the plain text file is not runnable, and no adapter launches.
    expect((await runtime.run("/usr/bin/ps", ["-e", "-o", "pid"])).exit).toMatchObject({
      kind: "start-failed",
      error: "EACCES",
    })
    expect(launched).toBe(0)
    const release = runtime.registerProgram("/usr/bin/procps-contract-control", {
      command: {
        load: async () => {
          loaded++
          throw new Error("registration-only control must not load a command")
        },
      },
    })
    expect(loaded).toBe(0)
    release()
    expect(loaded).toBe(0)
  } finally {
    await runtime.dispose()
  }
  expect(runtime.disposed).toBe(true)
}, 15_000)

test("ordinary supervisor authority still denies a pkill sibling without delegated signals", async () => {
  const registry = new ExecutableRegistry()
  const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
  for (const name of ["/bin/fixture", "/usr/bin/pkill"])
    registry.register(name, { module, adapter: "preview1" })
  const owned = ownedSupervisor({ registry, launch: () => ({ terminate() {} }) })
  const { supervisor, root } = owned
  try {
    const request = {
      executable: "/bin/fixture",
      argv: ["fixture", "owned"],
      cwd: "/",
      env: {},
      job: -1,
      fds: [],
    }
    const target = await owned.spawn(request)
    const pkill = await owned.spawn({
      ...request,
      executable: "/usr/bin/pkill",
      argv: ["pkill", "-P", String(root), "fixture"],
    })
    expect(processRows(supervisor.table.values())).toEqual([
      { pid: target, parentPid: root, comm: "fixture", args: "fixture owned" },
      { pid: pkill, parentPid: root, comm: "pkill", args: `pkill -P ${root} fixture` },
    ])
    expect(supervisor.canSignal(pkill, target)).toBe(false)
    expect(supervisor.canSignal(root, target)).toBe(true)
    expect(supervisor.get(target)?.result).toBeNull()
  } finally {
    owned.dispose()
  }
  expect(Array.from(supervisor.table.values())).toEqual([])
})

test("current Waffle signal validation accepts stop signals and rejects signal zero and reserved signals", () => {
  for (const signal of [1, 2, 9, 10, 13, 15, 18, 19, 20, 21, 22, 64])
    expect(checkedSignal(signal)).toBe(signal)
  for (const signal of [0, 32, 33, 65]) expect(() => checkedSignal(signal)).toThrow()
})
