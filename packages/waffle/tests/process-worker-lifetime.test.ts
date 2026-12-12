import { afterEach, expect, test } from "bun:test"
import { createRuntime } from "../runtime.js"
import { DescriptorTable } from "../core/descriptors.js"
import { WorkerProcessClient, createWorkerProcessTransport } from "../proc/worker-client.js"
import { preview1CommandModule } from "./fixtures/preview1-command.js"
import {
  onAbandonedTest,
  realGlobalWorker,
  swapGlobalWorker,
  useGlobalWorkerRestore,
} from "./helpers/test-worker.js"
import { SignalClaim } from "../proc/signals.js"
import { publishHostSpawn } from "../proc/owner/host-spawn.js"

useGlobalWorkerRestore(afterEach)
const workerUrl = new URL("../browser/preview1-worker.ts", import.meta.url).href

async function runChild(runtime: ReturnType<typeof createRuntime>): Promise<void> {
  const descriptors = new DescriptorTable()
  try {
    await runtime.filesystem.mkdirp("/bin")
    await runtime.filesystem.writeFile("/bin/fixture", "fixture", { mode: 0o755 })
    runtime.registerAdapter("fixture", (context, service) =>
      service.launchWorker(context, {
        worker: workerUrl,
        request: { module: context.module, args: [], env: {} },
      }),
    )
    runtime.registerProgram("/bin/fixture", {
      adapter: "fixture",
      module: preview1CommandModule,
      cooperative: true,
    })
    const service = await runtime.processes()
    const transport = createWorkerProcessTransport({
      pid: runtime.identities.pid(),
      job: runtime.identities.job(),
      identity: runtime.identities.buffer,
    })
    transport.data = { filesystem: runtime.filesystem.createIdentity() }
    await service.adoptRuntimeRoot(transport, { memory: [] })
    const client = new WorkerProcessClient({
      signalClaim: SignalClaim.MAIN,
      transport,
      descriptors,
      codec: {
        export() {
          throw new Error("No descriptors exported by this fixture")
        },
        import() {
          throw new Error("No descriptors imported by this fixture")
        },
        discard() {},
      },
      postMessage: () => {},
      processOwner: service.processOwner(transport.pid),
    })
    const pid = await publishHostSpawn(client, client.pid, {
      executable: "/bin/fixture",
      argv: [],
      env: {},
      cwd: "/",
      job: -1,
      fds: [],
    })
    await service.admitted(pid)
    const supervisor = await service.ready()
    expect(await supervisor.waitForExit(client.pid, pid)).toEqual({
      kind: "exited",
      code: 0,
      status: 0,
    })
  } finally {
    descriptors.dispose()
  }
}

for (const delayed of [false, true])
  test(`stopped process Worker releases launch closures after physical stop, delayed=${delayed}`, async () => {
    const workers: Worker[] = []
    const allWorkers: Worker[] = []
    const stopping = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const restoreWorker = swapGlobalWorker(
      class extends realGlobalWorker {
        private readonly processWorker: boolean
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options)
          allWorkers.push(this)
          this.processWorker = String(url) === workerUrl
          if (this.processWorker) workers.push(this)
        }
        // oxlint-disable-next-line typescript/no-misused-promises -- Worker.terminate fakes model Node's promise-returning terminate, which the runtime awaits when present.
        override async terminate(): Promise<void> {
          if (this.processWorker && delayed) {
            stopping.resolve()
            await release.promise
          }
          await super.terminate()
        }
      },
    )
    let runtime: ReturnType<typeof createRuntime> | undefined
    const stopAllWorkers = () =>
      Promise.all(
        allWorkers.map((worker) => Reflect.apply(realGlobalWorker.prototype.terminate, worker, [])),
      )
    const disarm = onAbandonedTest(async () => {
      restoreWorker()
      release.resolve()
      await stopAllWorkers()
      await runtime?.dispose().catch(() => {})
    })
    try {
      runtime = createRuntime({
        workers: { fs: new URL("../browser/fs-worker.ts", import.meta.url) },
        filesystem: {
          storage: "memory",
        },
      })
      await runChild(runtime)
      const disposal = runtime.dispose()
      if (delayed) {
        await stopping.promise
        expect(workers[0]!.onmessage).not.toBeNull()
        expect(workers[0]!.onerror).not.toBeNull()
      }
      release.resolve()
      await disposal
      // Retain the real native wrapper, independently of the engine's destruction timing.
      expect(workers).toHaveLength(1)
      expect(workers[0]!.onmessage).toBeNull()
      expect(workers[0]!.onerror).toBeNull()
    } finally {
      restoreWorker()
      release.resolve()
      try {
        await runtime?.dispose()
      } finally {
        await stopAllWorkers()
        disarm()
      }
    }
  })
