import { createRuntime, type Runtime } from "../../index.js"
import { defineProgramPackage, installPrograms, type PackageProgram } from "../../programs/index.js"
import { eventually } from "./relay-lanes.js"

type RuntimeOptions = Parameters<typeof createRuntime>[0]
export type ThreadedCommand = ReturnType<Runtime["spawn"]>

/**
 * One threaded Preview 1 program on the default launcher: a fresh runtime with the guest
 * installed as `/bin/threaded`, beside any programs it starts. Tests start it (or install it and
 * spawn it themselves), then settle it once every image of its process
 * stopped and the process's shared backing passed its images fence.
 */
export class ThreadedProgram {
  #runtime: Runtime | undefined
  /**
   * The page's backings before this program started. The ledger is the page's, so it still
   * lists earlier runtimes' backings, one in debt among them when its runtime was disposed first.
   */
  #earlier: ReadonlySet<symbol> = new Set()

  get runtime(): Runtime {
    if (!this.#runtime) throw new Error("no threaded program was started")
    return this.#runtime
  }

  async start(
    source: Uint8Array<ArrayBuffer>,
    options?: RuntimeOptions,
    programs: readonly PackageProgram[] = [],
  ): Promise<ThreadedCommand> {
    return (await this.install(source, options, programs)).spawn("/bin/threaded", [])
  }

  /** The fresh runtime with the guest installed as `/bin/threaded`, not yet started. */
  async install(
    source: Uint8Array<ArrayBuffer>,
    options?: RuntimeOptions,
    programs: readonly PackageProgram[] = [],
  ): Promise<Runtime> {
    const runtime = createRuntime(options)
    this.#runtime = runtime
    this.#earlier = new Set(runtime.sharedMemory.snapshot().sharedGuests.map(({ id }) => id))
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "threaded",
        programs: programs.concat({ path: "/bin/threaded", source: async () => source }),
      }),
    ])
    return runtime
  }

  /** The page can still hold other runtimes' backings while their collection is pending. */
  backings() {
    return this.runtime.sharedMemory
      .snapshot()
      .sharedGuests.filter(({ id }) => !this.#earlier.has(id))
  }

  /** The command's result once its process's shared backing retired. */
  async settled(command: ThreadedCommand): Promise<Awaited<ThreadedCommand["result"]>> {
    const result = await command.result
    const retired = () =>
      this.backings().every((backing) => backing.phase === "awaiting-collection")
    await eventually(retired, true)
    return result
  }

  async dispose(): Promise<void> {
    const runtime = this.#runtime
    this.#runtime = undefined
    await runtime?.dispose()
  }
}
