import { DescriptorTable } from "../core/descriptors.js"
import { RIGHTS_ALL } from "../core/rights.js"
import { inspectThreadSource } from "../memory/declarations.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { adoptPipeRuntimeRoot, createThreadRuntime } from "./threads-runtime-host.js"
import type { SharedMemorySnapshot } from "../memory/reservations.js"
import { PipeController } from "../proc/pipes.js"
import { WAIT_REGISTRATION_WORDS } from "../core/control/park-lane.js"
import { THREAD_LANE_BYTES } from "../thread/lane.js"
import { THREAD_TERMINAL_SIGNAL_BYTES } from "../thread/protocol.js"
import { announcePipe } from "./owner-page-helpers.js"
import { publishHostSpawn } from "../proc/owner/host-spawn.js"

export type CThreadsRuntimeMode = "pair" | "repeat" | "nested"
export const cThreadArtifactSha256 =
  "192fab10c4bea25361414023dc578f8f8fb25bf664a9c61d5ebd931dfe0e9167"
export const cThreadReceiptSha256 =
  "6e4c9dee7052e462ae7f9d262f2ba09f7cd9f44cfe8e4294039bdbe1a0cd5afa"
export const threadGuestControlBytes =
  WAIT_REGISTRATION_WORDS * Int32Array.BYTES_PER_ELEMENT +
  THREAD_TERMINAL_SIGNAL_BYTES +
  THREAD_LANE_BYTES

const documentIdentity = Object.freeze({
  nonce: crypto.randomUUID(),
  timeOrigin: performance.timeOrigin,
  url: globalThis.location?.href ?? "Bun",
})

function check(value: unknown, label: string): asserts value {
  if (!value) throw new Error(label)
}

function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), 15_000)
  })
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer))
}

async function workerAtomicControl(local: boolean) {
  const nonce = crypto.randomUUID()
  const shared = new SharedArrayBuffer(4)
  const worker = new Worker(
    local ? new URL("./c-threads-positive-worker.ts", import.meta.url).href : "/c-positive.js",
  )
  const reply = Promise.withResolvers<unknown>()
  worker.onmessage = (event) => reply.resolve(event.data)
  worker.onerror = (event) => reply.reject(new Error(event.message))
  const { timeOrigin, url } = documentIdentity
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("C Worker/atomic positive control deadline")),
        10_000,
      )
    })
    worker.postMessage({ shared, nonce })
    const data = await Promise.race([reply.promise, expired])
    check(
      data && typeof data === "object" && "nonce" in data && "atomic" in data,
      "C Worker/atomic positive control response missing",
    )
    check(
      data.nonce === nonce && data.atomic === 42 && Atomics.load(new Int32Array(shared), 0) === 42,
      "C Worker/atomic positive control did not arm",
    )
    return {
      nonce,
      documentNonce: documentIdentity.nonce,
      atomic: 42,
      timeOrigin,
      url,
      isolated: globalThis.crossOriginIsolated ?? false,
    }
  } finally {
    clearTimeout(timer)
    await worker.terminate()
  }
}

function sourceAdmission(source: Uint8Array) {
  try {
    return { kind: "accepted", declaration: inspectThreadSource(source) }
  } catch (error) {
    return { kind: "rejected", error: String(error) }
  }
}

function observeWorkers() {
  const NativeWorker = globalThis.Worker
  const created: Worker[] = []
  const stopped = new Set<Worker>()
  const urls: string[] = []
  const memories = new Set<WebAssembly.Memory>()
  const initialBytes: number[] = []
  const readyTids: number[] = []
  const returnedTids: number[] = []
  const guestMemoryObservations: { kind: unknown; tid: number; bytes: number }[] = []
  const receive = ({ data }: MessageEvent<unknown>) => {
    if (!data || typeof data !== "object" || !("kind" in data) || !("thread" in data)) return
    const thread = data.thread
    if (
      !thread ||
      typeof thread !== "object" ||
      !("tid" in thread) ||
      typeof thread.tid !== "number"
    )
      return
    if ("observedGuestBytes" in data && typeof data.observedGuestBytes === "number")
      guestMemoryObservations.push({
        kind: data.kind,
        tid: thread.tid,
        bytes: data.observedGuestBytes,
      })
    if (data.kind === "ready") readyTids.push(thread.tid)
    if (data.kind === "thread-returned") returnedTids.push(thread.tid)
  }
  const observe = (message: unknown) => {
    if (!message || typeof message !== "object" || !("memory" in message)) return
    if (!(message.memory instanceof WebAssembly.Memory) || memories.has(message.memory)) return
    memories.add(message.memory)
    initialBytes.push(message.memory.buffer.byteLength)
  }
  globalThis.Worker = class extends NativeWorker {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options)
      created.push(this)
      urls.push(String(url))
      this.addEventListener("message", receive)
    }
    override postMessage(message: unknown, transfer?: Transferable[] | StructuredSerializeOptions) {
      observe(message)
      if (transfer === undefined) return super.postMessage(message)
      if (Array.isArray(transfer)) return super.postMessage(message, transfer)
      return super.postMessage(message, transfer)
    }
    override terminate() {
      const result = super.terminate()
      stopped.add(this)
      return result
    }
  }
  const snapshot = () => ({
    ready: readyTids.length,
    returned: returnedTids.length,
    readyTids,
    returnedTids,
    guestMemoryObservations,
    workers: created.length,
    stopped: stopped.size,
    urls,
    initialGuestBytes: initialBytes,
    currentGuestBytes: Array.from(memories, (memory) => memory.buffer.byteLength),
  })
  return {
    snapshot,
    async close() {
      try {
        await Promise.all(created.map((worker) => worker.terminate()))
      } finally {
        globalThis.Worker = NativeWorker
      }
    },
  }
}

export function cThreadControlDebt(
  snapshot: Pick<SharedMemorySnapshot, "debtBytes" | "holders">,
  expectedChildren: number,
) {
  const controlDebts = snapshot.holders.filter((holder) => holder.state === "debt")
  const passed =
    snapshot.debtBytes === (expectedChildren + 1) * threadGuestControlBytes &&
    controlDebts.length === expectedChildren + 1 &&
    controlDebts.every(
      (holder) =>
        holder.label === "guest-control" &&
        holder.scope === "worker" &&
        holder.declaredBytes === threadGuestControlBytes &&
        holder.grownBytes === null &&
        holder.shape.kind === "fixed-buffer" &&
        holder.shape.length === threadGuestControlBytes,
    )
  return { passed, controlDebts }
}

/** Waffle's default Preview 1 launcher has no thread workers: admission refuses the image. */
async function defaultLauncherRefusal(
  runtime: ReturnType<typeof createThreadRuntime>,
  source: Uint8Array<ArrayBuffer>,
  selected: CThreadsRuntimeMode,
  errors: string[],
) {
  const installation = await installPrograms(runtime, [
    defineProgramPackage({
      name: "c-threads-default",
      programs: [{ path: "/bin/c-threads-default", source: async () => source }],
    }),
  ])
  try {
    const { exit } = await bounded(
      runtime.spawn("/bin/c-threads-default", ["c-threads", selected]).result,
      "C default launcher refusal deadline",
    )
    // The refused start is the broker's only diagnostic; the explicit control must add none.
    const diagnostics = errors.splice(0)
    const refused =
      exit?.kind === "start-failed" &&
      exit.error === "ENOEXEC" &&
      diagnostics.length === 1 &&
      diagnostics[0]!.endsWith("the default launcher cannot start threads")
    return { exit, diagnostics, refused }
  } finally {
    await installation.dispose()
  }
}

/** The bytes enter the real registry, source admission, supervisor and thread broker. */
export async function runCThreadsRuntime(
  source: Uint8Array<ArrayBuffer>,
  selected: CThreadsRuntimeMode,
  local = false,
) {
  const digest = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", source)),
    (value) => value.toString(16).padStart(2, "0"),
  ).join("")
  check(digest === cThreadArtifactSha256, "C artifact changed in the execution host")
  const control = await workerAtomicControl(local)
  const observer = observeWorkers()
  const errors: string[] = []
  const runtime = createThreadRuntime(local, errors)
  const descriptors = new DescriptorTable()
  const pipe = new PipeController({ relay: "manual" })
  try {
    const defaultRoute = await defaultLauncherRefusal(runtime, source, selected, errors)
    runtime.registerAdapter("c-threads", (context, service) =>
      service.launchWorker(context, {
        worker: local
          ? new URL("../browser/preview1-worker.ts", import.meta.url).href
          : "/preview1-worker.js",
        threaded: {
          serviceWorkerUrl: local
            ? new URL("../thread/service-worker.ts", import.meta.url).href
            : "/thread-service.js",
          guestWorkerUrl: local
            ? new URL("./c-threads-runtime-guest.ts", import.meta.url).href
            : "/thread-guest.js",
        },
        request: {
          module: context.module,
          args: context.request.argv,
          env: context.request.env,
          interruptible: context.interruptible,
        },
      }),
    )
    runtime.registerProgram("/bin/c-threads", { adapter: "c-threads", source })
    await runtime.filesystem.writeFile("/bin/c-threads", "registered", { mode: 0o755 })
    const { service, supervisor, root, client, notices } = await adoptPipeRuntimeRoot(
      runtime,
      descriptors,
    )
    const reader = pipe.retain(root.pid, "read")
    descriptors.openAt(1, pipe.retain(root.pid, "write"), RIGHTS_ALL, RIGHTS_ALL)
    announcePipe(service, root.pid, reader)
    const pid = await publishHostSpawn(client, root.pid, {
      executable: "/bin/c-threads",
      argv: ["c-threads", selected],
      env: {},
      cwd: "/",
      job: -1,
      fds: [
        { parent: 1, child: 1 },
        { parent: 1, child: 2 },
      ],
    })
    while (notices.length) await service.runtimeMessage(notices.shift()!, root.pid)
    await service.admitted(pid)
    await supervisor.start(pid)
    const exit = await bounded(supervisor.waitForExit(root.pid, pid), "C Runtime exit deadline")
    // A pipe read returns at most one writer's record, so read until nothing is queued.
    const decoder = new TextDecoder()
    const chunk = new Uint8Array(4096)
    let output = ""
    for (let size = reader.tryRead([chunk]); size > 0; size = reader.tryRead([chunk]))
      output += decoder.decode(chunk.subarray(0, size))
    reader.close()
    await bounded(runtime.dispose(), "C Runtime disposal deadline")
    const snapshot = runtime.sharedMemory.snapshot()
    const workers = observer.snapshot()
    const expectedChildren = selected === "repeat" ? 16 : 2
    const debt = cThreadControlDebt(snapshot, expectedChildren)
    const cleanExit =
      defaultRoute.refused &&
      exit.kind === "exited" &&
      exit.code === 0 &&
      output === "c-threads-ok\n"
    const everyChildThreadReturned =
      workers.returned === expectedChildren &&
      workers.ready === expectedChildren + 1 &&
      new Set(workers.readyTids).size === expectedChildren + 1 &&
      new Set(workers.returnedTids).size === expectedChildren &&
      workers.returnedTids.every((tid) => tid !== 1 && workers.readyTids.includes(tid))
    const guestMemoryWithinBounds =
      workers.initialGuestBytes.length === 1 &&
      workers.initialGuestBytes[0] === 17 * 65_536 &&
      workers.guestMemoryObservations.length > 0 &&
      workers.guestMemoryObservations.every(
        (item) => item.bytes >= 17 * 65_536 && item.bytes <= 512 * 65_536,
      )
    const sharedGuestAwaitingCollection =
      snapshot.sharedGuests.length === 1 &&
      snapshot.sharedGuests.every(
        (item) =>
          item.initialPages === 17 &&
          item.actualMaximumPages === 512 &&
          item.sourceMaximumPages === 16_384 &&
          item.chargedBytes === 33_554_432 &&
          item.phase === "awaiting-collection" &&
          item.fence === "passed" &&
          item.aliases.retained === 0 &&
          item.continuations.active === 0,
      )
    const cleanTeardown =
      workers.stopped === workers.workers && runtime.disposed && debt.passed && errors.length === 0
    const sameDocumentControl =
      control.documentNonce === documentIdentity.nonce &&
      control.url === (globalThis.location?.href ?? "Bun")
    const passed =
      cleanExit &&
      everyChildThreadReturned &&
      guestMemoryWithinBounds &&
      sharedGuestAwaitingCollection &&
      cleanTeardown &&
      sameDocumentControl
    return {
      passed,
      selected,
      control,
      timeOrigin: documentIdentity.timeOrigin,
      observedTimeOrigin: performance.timeOrigin,
      documentNonce: documentIdentity.nonce,
      documentURL: globalThis.location?.href ?? "Bun",
      artifactSha256: digest,
      sourceAdmission: sourceAdmission(source),
      defaultRoute: { exit: defaultRoute.exit, diagnostics: defaultRoute.diagnostics },
      exit,
      output,
      expectedChildren,
      ...workers,
      sharedGuests: snapshot.sharedGuests,
      debtBytes: snapshot.debtBytes,
      controlDebts: debt.controlDebts,
      errors,
      compilerInvoked: false,
      runtimeDisposed: runtime.disposed,
      isolated: globalThis.crossOriginIsolated ?? false,
    }
  } finally {
    descriptors.dispose()
    pipe.dispose()
    try {
      await bounded(runtime.dispose(), "C Runtime final disposal deadline")
    } finally {
      await observer.close()
    }
  }
}
