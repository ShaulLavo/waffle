import { afterEach, expect, test } from "bun:test"
import { linkSync, readdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { EACCES } from "../core/control/errno.js"
import type { DescriptorTable } from "../core/descriptors.js"
import { createRuntime, Errno } from "../index.js"
import { installPrograms, type ProgramPackage } from "../programs/index.js"
import { VfsEngine } from "../vfs/engine.js"
import { HostDirectoryDriver, type HostDirectoryOptions } from "../vfs/hostfs/driver.js"
import { preview1CommandBytes } from "./fixtures/preview1-command.js"
import { createProgramShell } from "./fixtures/program-shell.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { makeHostScratch } from "./support/host-tree.js"
import { HOST_MOUNT, hostCallsWith, inHost, rejectsWith } from "./support/hostfs-harness.js"

const hostTest = test.skipIf(process.platform !== "linux")
const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const release of cleanup.splice(0).toReversed()) await release()
})

const tool = inHost("tool")
const executable = { mode: 0o755 }
const pkg = (path: string, aliases?: string[]): ProgramPackage => ({
  name: "tools",
  programs: [{ path, aliases, source: async () => preview1CommandBytes() }],
})

async function setup() {
  const scratch = makeHostScratch()
  cleanup.push(scratch.remove)
  const tables: DescriptorTable[] = []
  cleanup.push(() => {
    for (const table of tables) table.dispose()
  })
  let engine!: VfsEngine
  const Kernel = kernelWorkerClass({
    host: {
      createEngine: (tmpfsBudget) => (engine = new VfsEngine({ tmpfsBudget })),
    },
  })
  const runtime = createRuntime({ workers: { fs: () => new Kernel() as unknown as Worker } })
  cleanup.push(() => runtime.dispose())
  // The installer must be able to write here again after the host mount is gone.
  await runtime.filesystem.mkdirp(HOST_MOUNT)
  const mount = async (options?: HostDirectoryOptions) => {
    const driver = await HostDirectoryDriver.open(scratch.path, options)
    cleanup.push(() => driver.release())
    const mounted = await engine.mount({ at: HOST_MOUNT, driver })
    return () => engine.unmount(mounted.id)
  }
  return { runtime, dir: scratch.path, mount, shell: () => createProgramShell(runtime, tables) }
}

hostTest("install refuses a new marker and its missing parents on the host", async () => {
  const { runtime, dir, mount } = await setup()
  await mount()
  await rejectsWith(installPrograms(runtime, [pkg(tool)]), Errno.ENOTSUP)
  const parent = await runtime.filesystem.root("/")
  cleanup.push(() => parent.close())
  await parent.symlink(HOST_MOUNT, "alias")
  await rejectsWith(installPrograms(runtime, [pkg("/alias/bin/tool")]), Errno.ENOTSUP)
  expect(readdirSync(dir)).toEqual([])
})

hostTest("install refuses even a matching host marker and rolls back earlier aliases", async () => {
  const { runtime, dir, mount } = await setup()
  const local = "/bin/tool"
  const marker = `waffle program: tools ${local}\n`
  writeFileSync(join(dir, "tool"), marker, executable)
  const unmount = await mount()
  const packages = [pkg(local, [tool])]
  await rejectsWith(installPrograms(runtime, packages), Errno.ENOTSUP)
  expect(await runtime.filesystem.lookup(local)).toBeUndefined()
  expect(await runtime.filesystem.readFile(tool)).toEqual(new TextEncoder().encode(marker))
  await unmount()
  const installed = await installPrograms(runtime, packages)
  await installed.dispose()
})

hostTest(
  "a host mount hides a binding until unmount and leaves other executables alone",
  async () => {
    const { runtime, dir, mount, shell } = await setup()
    writeFileSync(join(dir, "tool"), preview1CommandBytes(), executable)
    writeFileSync(join(dir, "raw"), preview1CommandBytes(), executable)
    symlinkSync("raw", join(dir, "link"))
    let launches = 0
    const installation = await installPrograms(runtime, [pkg(tool, [inHost("link")])], {
      launcher(context) {
        launches++
        context.started()
        context.exit(7)
        return { terminate() {} }
      },
    })
    const root = await shell()
    expect(await root.exec(tool, ["tool"])).toMatchObject({ kind: "exited", code: 7 })
    const unmount = await mount()
    expect(await root.access(inHost("raw"))).toBe(0)
    expect(await root.exec(inHost("raw"), ["raw"])).toMatchObject({ kind: "exited", code: 0 })
    expect(await root.access(tool)).toBe(-EACCES)
    expect(await root.exec(tool, ["tool"])).toMatchObject({ kind: "start-failed", error: "EACCES" })
    expect(await root.access(inHost("link"))).toBe(-EACCES)
    expect(launches).toBe(1)
    await runtime.filesystem.drain()
    await unmount()
    expect(await root.exec(tool, ["tool"])).toMatchObject({ kind: "exited", code: 7 })
    await installation.dispose()
  },
)

hostTest("a direct registration cannot run a host revision through another hard link", async () => {
  const { runtime, dir, mount, shell } = await setup()
  writeFileSync(join(dir, "tool"), "marker", executable)
  linkSync(join(dir, "tool"), join(dir, "other"))
  // Hold the clock and both file times still across the same-size host rewrite.
  const calls = hostCallsWith(({ base }) => {
    const time = base.now()
    const stamp = { mtimeNs: time, ctimeNs: time }
    return {
      now: () => time,
      fstat: async (handle) => ({ ...(await base.fstat(handle)), ...stamp }),
      lstat: async (dir, name) => ({ ...(await base.lstat(dir, name)), ...stamp }),
    }
  })
  await mount({ calls })
  const root = await shell()
  const adapter = "direct"
  runtime.registerAdapter(adapter, (context) => {
    context.started()
    context.exit(7)
    return { terminate() {} }
  })
  const unregister = runtime.registerProgram(tool, { adapter, source: preview1CommandBytes() })
  const access = await root.access(tool)
  writeFileSync(join(dir, "tool"), "edited")
  expect(await root.exec(inHost("other"), ["other"])).toMatchObject({
    kind: "start-failed",
    error: "EACCES",
  })
  expect(access).toBe(-EACCES)
  unregister()
})
