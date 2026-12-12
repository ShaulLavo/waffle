import { createRuntime, type RuntimeSupervisor } from "../runtime.js"
import { pageRootClient } from "./fixtures/page-root-client.js"
import type { WorkerProcessClient } from "../proc/worker-client.js"
import { publishHostSpawn } from "../proc/owner/host-spawn.js"

/** @browserEntry Playwright runs the sibling kill through this bundle to share the page ledger. */
export { runThreadsRuntime } from "./threads-runtime-browser.js"

export interface FastExitOptions {
  readonly runs: number
  /** Guests started together in each batch. */
  readonly concurrency: number
  /** Milliseconds each page task spends busy while guests run, as on a loaded page. */
  readonly pageBusyMs: number
  /** Signal sent right after start, which can end the process before its Worker handles the
   * bootstrap; 0 lets every guest exit by itself. */
  readonly signal: number
}

interface FastExitReport {
  readonly runs: number
  /** Exit status count by code. */
  readonly codes: Readonly<Record<string, number>>
}

/**
 * @browserEntry Starts `runs` guests whose `_start` returns at once, optionally signalled right
 * after start, through the real runtime, broker, filesystem kernel and notification relay, and
 * reaps each one.
 */
export async function fastExits(options: FastExitOptions): Promise<FastExitReport> {
  const runtime = createRuntime({
    workers: {
      fs: "/fs-worker.js",
      notification: "/notification-worker.js",
      processOwner: "/process-owner-worker.js",
    },
    filesystem: { storage: "memory" },
  })
  let supervisor: RuntimeSupervisor | undefined
  runtime.registerAdapter("fast-exit", (context, service) => {
    const handle = service.launchWorker(context, {
      worker: "/worker.js",
      request: { module: context.module, args: context.request.argv, env: {} },
    })
    // The page starts a child when it receives the owner's launch payload, so the signal goes
    // out as the Worker is created, before it can handle its bootstrap.
    if (options.signal) void supervisor?.kill(context.pid, options.signal)
    return handle
  })
  const source = exitModule()
  const module = await WebAssembly.compile(source)
  runtime.registerProgram("/exit", { adapter: "fast-exit", module, cooperative: true })
  const { root, connect, descriptors, notices } = pageRootClient(runtime)
  let client!: WorkerProcessClient
  const service = await runtime.processes()
  const flush = async () => {
    while (notices.length) await service.runtimeMessage(notices.shift()!, root.pid)
  }
  const codes: Record<string, number> = {}
  const one = async (supervisor: RuntimeSupervisor, pid: number) => {
    await service.admitted(pid)
    await supervisor.start(pid)
    const result = await supervisor.waitForExit(root.pid, pid)
    codes[result.code] = (codes[result.code] ?? 0) + 1
    client.wait(root.pid, pid)
  }
  let loaded = true
  const load = () => {
    const end = performance.now() + options.pageBusyMs
    while (performance.now() < end);
    if (loaded) setTimeout(load, 0)
  }
  if (options.pageBusyMs) setTimeout(load, 0)
  try {
    await runtime.filesystem.writeFile("/exit", source, { mode: 0o755 })
    await service.adoptRuntimeRoot(root, { memory: [] })
    client = connect(service)
    supervisor = await service.ready()
    for (let done = 0; done < options.runs; done += options.concurrency) {
      const batch = Math.min(options.concurrency, options.runs - done)
      const pids = await Promise.all(
        Array.from({ length: batch }, () =>
          publishHostSpawn(client, root.pid, {
            executable: "/exit",
            argv: ["exit"],
            env: {},
            cwd: "/",
            job: -1,
            fds: [],
          }),
        ),
      )
      await flush()
      await Promise.all(pids.map((pid) => one(supervisor!, pid)))
      await flush()
    }
  } finally {
    loaded = false
    descriptors.dispose()
    await runtime.dispose()
  }
  return { runs: options.runs, codes }
}

const text = (value: string) => [value.length].concat(Array.from(value, (c) => c.charCodeAt(0)))
const section = (id: number, bytes: number[]) => [id, bytes.length].concat(bytes)

/** Original tiny command: one shared memory page and a `_start` that returns at once. */
function exitModule(): Uint8Array<ArrayBuffer> {
  return new Uint8Array(
    [0, 97, 115, 109, 1, 0, 0, 0].concat(
      section(1, [1, 0x60, 0, 0]),
      section(3, [1, 0]),
      section(5, [1, 3, 1, 1]),
      section(7, [2].concat(text("memory"), [2, 0], text("_start"), [0, 0])),
      section(10, [1, 2, 0, 0x0b]),
    ),
  )
}
