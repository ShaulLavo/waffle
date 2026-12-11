import { createRuntime, type Runtime } from "../../index.js"
import {
  defineProgramPackage,
  installPrograms,
  type PackageProgram,
} from "../../programs/index.js"
import { eventually } from "./relay-lanes.js"

type RuntimeOptions = Parameters<typeof createRuntime>[0]
export type ThreadedCommand = ReturnType<Runtime["spawn"]>

/**
 * One threaded Preview 1 program on the default launcher: a fresh runtime with the guest
 * installed as `/bin/threaded`, beside any programs it starts. Tests start it, then settle it once every image of its process
 * stopped and the process's shared backing passed its images fence.
 */
export class ThreadedProgram {
  #runtime: Runtime | undefined

  get runtime(): Runtime {
    if (!this.#runtime) throw new Error("no threaded program was started")
    return this.#runtime
  }

  async start(
    source: Uint8Array<ArrayBuffer>,
    options?: RuntimeOptions,
    programs: readonly PackageProgram[] = [],
  ): Promise<ThreadedCommand> {
    const runtime = createRuntime(options)
    this.#runtime = runtime
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "threaded",
        programs: programs.concat({ path: "/bin/threaded", source: async () => source }),
      }),
    ])
    return runtime.spawn("/bin/threaded", [])
  }

  /** The command's result once its process's shared backing retired. */
  async settled(command: ThreadedCommand): Promise<Awaited<ThreadedCommand["result"]>> {
    const result = await command.result
    const runtime = this.runtime
    const retired = () =>
      runtime.sharedMemory
        .snapshot()
        .sharedGuests.every((backing) => backing.phase === "awaiting-collection")
    await eventually(retired, true)
    return result
  }

  async dispose(): Promise<void> {
    const runtime = this.#runtime
    this.#runtime = undefined
    await runtime?.dispose()
  }
}
