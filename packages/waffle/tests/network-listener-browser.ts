import type {
  RuntimeNetworkListener,
  RuntimeNetworkListenerHandle,
  RuntimeNetworkProcessOwner,
} from "../browser/net/listeners.js"
import { createRing } from "../browser/net/ring.js"
import { createRuntime, type RuntimeNetwork } from "../index.js"
import { publishHostSpawn } from "../proc/owner/host-spawn.js"
import { supervisedHost } from "./support/process-host.js"
import { pageRootClient } from "./fixtures/page-root-client.js"
import type { NetworkCommand, NetworkWorkerMessage } from "./network-browser-worker.js"

const firstPort = 32140
const secondPort = 32141
const manualPort = 32142
const host = supervisedHost()
const runtime = createRuntime({
  workers: { fs: "/network-fs.js", processOwner: "/process-owner-worker.js" },
  processHost: host.processHost,
})
const network = runtime.network()
const guests = new Set<ReturnType<typeof networkGuest>>()
const channel = new BroadcastChannel("listener-test")
const advertisement = Promise.withResolvers<RuntimeNetworkListener[]>()
channel.onmessage = ({ data }) => advertisement.resolve(data)
const lease = Promise.withResolvers<void>()

function check(value: unknown, message: string): asserts value {
  if (!value) throw Error(message)
}

function networkGuest(network: RuntimeNetwork, owner?: RuntimeNetworkProcessOwner) {
  const ring = createRing()
  const helper = network.createHelper({
    ring,
    owner,
    fetch: () => Promise.reject(Error("No outbound fetch")),
  })
  const worker = new Worker("/network-worker.js", { type: "module" })
  const ready = Promise.withResolvers<void>()
  let pending: ReturnType<typeof Promise.withResolvers<unknown>> | undefined
  const reject = (error: Error) => {
    ready.reject(error)
    pending?.reject(error)
    pending = undefined
  }
  worker.onerror = (error) => reject(Error(error.message))
  worker.onmessage = ({ data }: MessageEvent<NetworkWorkerMessage>) => {
    if (data.kind === "ready") return ready.resolve()
    if (data.kind === "net") return helper.handle(data.request)
    const call = pending
    pending = undefined
    if (data.kind === "error") call?.reject(Error(data.message))
    else call?.resolve(data.value)
  }
  worker.postMessage({ kind: "init", ring })
  return {
    ready: ready.promise,
    call(command: NetworkCommand) {
      check(!pending, "The fixture runs one command per worker at a time")
      const call = (pending = Promise.withResolvers<unknown>())
      worker.postMessage({ kind: "command", id: 1, command })
      return call.promise
    },
    retire() {
      worker.terminate()
      helper.dispose()
    },
  }
}

async function server(owner?: RuntimeNetworkProcessOwner) {
  const guest = networkGuest(await network, owner)
  guests.add(guest)
  await guest.ready
  return guest
}

async function acquire() {
  const acquired = Promise.withResolvers<void>()
  void navigator.locks
    .request("listener-test", () => {
      acquired.resolve()
      return lease.promise
    })
    .catch(acquired.reject)
  await acquired.promise
}

async function open(guest: Awaited<ReturnType<typeof server>>, port: number) {
  const listener = await guest.call({ op: "listen", port })
  check(typeof listener === "number" && listener > 0, `Bind ${port} failed`)
  return listener
}

function listenerAt(network: RuntimeNetwork, port: number): RuntimeNetworkListener {
  const listener = network.getListenerSnapshot().find(({ route }) => route.port === port)
  check(listener, `Snapshot omitted port ${port}`)
  return listener
}

async function checkHTTP(
  network: RuntimeNetwork,
  handle: RuntimeNetworkListenerHandle,
  guest: Awaited<ReturnType<typeof server>>,
  listener: number,
  target: string,
) {
  const route = network.resolveListener(handle)
  check(route, "Listener route missing on its owning runtime")
  const response = Promise.withResolvers<string>()
  const decoder = new TextDecoder()
  let body = ""
  check(
    route.request(
      { method: "GET", target, headers: [], body: null },
      {
        head: ({ status }) => check(status === 200, `Unexpected HTTP status ${status}`),
        data: (chunk) => {
          body += decoder.decode(chunk, { stream: true })
        },
        end: () => response.resolve(body + decoder.decode()),
        error: (error) => response.reject(Error(error)),
      },
    ),
    "Owner could not route its listener",
  )
  const [text] = await Promise.all([response.promise, guest.call({ op: "serve", listener })])
  check(JSON.parse(text).first === `GET ${target} HTTP/1.1`, `Wrong response for ${target}`)
}

async function jobLifecycle() {
  const current = await network
  const manual = await server()
  await open(manual, manualPort)
  let task: { guest: Awaited<ReturnType<typeof server>>; listener: number } | undefined
  runtime.registerHostAdapter("listener-test", async (context) => {
    const guest = await server(context)
    const listener = await open(guest, firstPort)
    await open(guest, secondPort)
    check(context.started(), "Listener process entry was revoked")
    task = { guest, listener }
    return { terminate: guest.retire }
  })
  await runtime.filesystem.writeFile("/listener-test", "test program", { mode: 0o755 })
  const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
  runtime.registerProgram("/listener-test", {
    adapter: "listener-test",
    module,
    cooperative: true,
  })
  const supervisor = await host.supervisor(runtime)
  const service = await runtime.processes()
  const page = pageRootClient(runtime)
  await service.adoptRuntimeRoot(page.root, { memory: [] })
  const client = page.connect(service)
  const root = page.root.pid
  async function start() {
    const pid = await publishHostSpawn(client, root, {
      executable: "/listener-test",
      argv: [],
      env: {},
      cwd: "/",
      job: 0,
      fds: [],
    })
    await service.admitted(pid)
    await supervisor.start(pid)
    const process = supervisor.get(pid)
    check(process && task, "Server process failed to start")
    const { job } = process
    const first = listenerAt(current, firstPort)
    const second = listenerAt(current, secondPort)
    for (const { owner } of [first, second]) {
      check(
        owner.kind === "process" && owner.pid === pid && owner.job === job,
        `Listener has the wrong owner for process ${pid} in job ${job}`,
      )
    }
    await checkHTTP(current, first.route, task.guest, task.listener, `/job-${job}`)
    return { pid, job, first }
  }
  const initial = await start()
  const releases = Promise.withResolvers<void>()
  const unsubscribe = current.subscribeListeners(() => {
    if (current.getListenerSnapshot().length === 1) releases.resolve()
  })
  try {
    supervisor.killJob(initial.job, 9)
    check(
      (await supervisor.waitForExit(root, initial.pid)).kind === "signaled",
      "Job termination failed",
    )
    await releases.promise
  } finally {
    unsubscribe()
  }
  check(
    listenerAt(current, manualPort).owner.kind === "manual",
    "Manual listener lost its attribution",
  )
  const replacement = await start()
  check(replacement.job !== initial.job, "Restart reused the old job")
  check(
    replacement.first.route.generation !== initial.first.route.generation,
    "Restart reused the route",
  )
  check(!current.resolveListener(initial.first.route), "Restart revived the old route")
}

const listenerBrowserControl = {
  async own() {
    await acquire()
    await jobLifecycle()
    const current = await network
    const listeners = current.getListenerSnapshot()
    channel.postMessage(listeners)
    return listeners
  },
  async observe() {
    const current = await network
    check(current.getListenerSnapshot().length === 0, "Peer runtime saw another tab's listeners")
    const listeners = await advertisement.promise
    check(listeners.length === 3, "Peer did not receive all advertised listeners")
    for (const { route } of listeners)
      check(!current.resolveListener(route), "Peer resolved another runtime's route")
    return listeners
  },
  async takeOver() {
    await acquire()
    const current = await network
    const remote = (await advertisement.promise).find(({ route }) => route.port === firstPort)
    check(remote, "Peer did not receive the old route")
    const guest = await server()
    const listener = await open(guest, firstPort)
    const local = listenerAt(current, firstPort)
    check(local.route.runtimeId !== remote.route.runtimeId, "Takeover reused the old runtime ID")
    check(!current.resolveListener(remote.route), "Takeover revived the remote route")
    await checkHTTP(current, local.route, guest, listener, "/after-takeover")
    return local
  },
  async dispose() {
    try {
      for (const guest of guests) guest.retire()
      await runtime.dispose()
    } finally {
      channel.close()
      lease.resolve()
    }
  },
}

declare global {
  interface Window {
    listenerBrowserControl: typeof listenerBrowserControl
  }
}

window.listenerBrowserControl = listenerBrowserControl
