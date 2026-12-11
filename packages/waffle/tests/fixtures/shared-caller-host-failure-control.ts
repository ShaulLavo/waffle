import assert from "node:assert/strict"
import { createRuntime } from "../../runtime.js"
import { captureProcessObserver } from "../../proc/observation.js"
import { publishHostSpawn } from "../../proc/owner/host-spawn.js"
import { supervisedHost } from "../support/process-host.js"
import { inProcessOwner } from "../owner-page-helpers.js"
import { pageRootClient } from "./page-root-client.js"

const NativeWorker = globalThis.Worker
const workers: Worker[] = []
globalThis.Worker = class extends NativeWorker {
  constructor(url: string | URL, options?: WorkerOptions) {
    super(url, options)
    workers.push(this)
  }
}
const host = supervisedHost()
const runtime = createRuntime({
  workers: {
    fs: new URL("../../browser/fs-worker.ts", import.meta.url),
    processOwner: inProcessOwner().source,
  },
  filesystem: {
    storage: "memory",
  },
  processHost: host.processHost,
})
let channel: MessageChannel | undefined
let controllerLaunches = 0
let controllerStops = 0
let genericLaunches = 0
try {
  runtime.registerHostAdapter("host", (context, service) => {
    genericLaunches++
    channel = new MessageChannel()
    if (process.argv[2] === "forbidden")
      return service.launchWorker(context, {
        worker: "must-not-construct",
        request: { module: context.module, args: [], env: {} },
      })
    const failure = new Error("host launcher accepted local work before failing")
    if (process.argv[2] === "reject") return Promise.reject(failure)
    throw failure
  })
  // The page starts the child as it admits it; the module waits until its controller is registered.
  const registered = Promise.withResolvers<void>()
  runtime.registerProgram("/host", {
    adapter: "host",
    cooperative: true,
    module: () =>
      registered.promise.then(
        () => new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)),
      ),
  })
  await runtime.filesystem.writeFile("/host", "registered", { mode: 0o755 })
  const service = await runtime.processes()
  const supervisor = await host.supervisor(runtime)
  const page = pageRootClient(runtime)
  await service.adoptRuntimeRoot(page.root, { memory: [] })
  const root = page.root.pid
  const pid = await publishHostSpawn(page.connect(service), root, {
    executable: "/host",
    argv: [],
    env: {},
    cwd: "/",
    job: -1,
    fds: [],
  })
  await service.admitted(pid)
  service.registerController(pid, {
    filesystem: runtime.filesystem.createIdentity(),
    launch() {
      controllerLaunches++
      throw new Error("unselected controller launch")
    },
    stop() {
      controllerStops++
    },
  })
  const observation = supervisor.get(pid)!.observation
  if (observation.kind === "directory-preset") throw new Error("unexpected preset observation")
  const observer = captureProcessObserver(observation)
  registered.resolve()
  await supervisor.start(pid)
  const exit = await supervisor.waitForExit(root, pid)
  let disposalRejected = false
  await runtime.dispose().catch(() => {
    disposalRejected = true
  })
  assert.equal(genericLaunches, 1)
  assert.equal(controllerLaunches, 0)
  assert.equal(workers.length, 1)
  console.log(
    JSON.stringify({
      mode: process.argv[2],
      exit,
      genericLaunches,
      controllerLaunches,
      controllerStops,
      localConsumerAccepted: channel !== undefined,
      disposalRejected,
      observation: observer.read(),
      nativeWorkersCreated: workers.length,
    }),
  )
} finally {
  channel?.port1.close()
  channel?.port2.close()
  await runtime.dispose().catch(() => {})
  for (const worker of workers) await Reflect.apply(NativeWorker.prototype.terminate, worker, [])
  globalThis.Worker = NativeWorker
}
