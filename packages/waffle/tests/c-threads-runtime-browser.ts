import { checkMovedNote, cwdHandshake } from "./threads-runtime-cwd.js"
import { inspectThreadSource } from "../memory/declarations.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createThreadRuntime } from "./threads-runtime-host.js"
import type { SharedMemorySnapshot } from "../memory/reservations.js"
import { ThreadImageWorkers } from "./threads-runtime-images.js"

export type CThreadsRuntimeMode = "pair" | "repeat" | "nested"
export const cThreadArtifactSha256 =
  "7568399b5760c2caacc7ec8d7ceffb5a03c20af72ca260df0c37b09dd6e75d6a"
export const cThreadReceiptSha256 =
  "07fca5ec97f4261d74c38b63a9f9e0502492d0ca21d40a801564fd0c9cd42cd3"
const EXECUTABLE = "/bin/c-threads"
const PAGE = 65_536
const BACKING = {
  initialPages: 17,
  actualMaximumPages: 512,
  sourceMaximumPages: 16_384,
  chargedBytes: 33_554_432,
} as const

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

const POLL_MS = 5
function eventually(predicate: () => boolean, label: string): Promise<void> {
  return bounded(
    new Promise<void>((resolve) => {
      const poll = () => (predicate() ? resolve() : void setTimeout(poll, POLL_MS))
      poll()
    }),
    label,
  )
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

type DebtView = Pick<SharedMemorySnapshot, "debtBytes" | "holders">

const debts = (snapshot: DebtView) => snapshot.holders.filter((holder) => holder.state === "debt")

/**
 * Debt this run left after disposal is only the guest-control buffers of Workers whose exit is
 * unproven. The ledger is the page's, so debt from earlier runs in this realm is set aside: debt
 * never retires and holders keep their order, so that debt leads the list.
 */
function controlDebt(before: DebtView, after: DebtView) {
  const controlDebts = debts(after).slice(debts(before).length)
  const passed =
    controlDebts.every((holder) => holder.label === "guest-control") &&
    controlDebts.reduce((sum, holder) => sum + holder.declaredBytes, 0) ===
      after.debtBytes - before.debtBytes
  return { passed, controlDebts: controlDebts.map((holder) => holder.declaredBytes) }
}

/** The retained C artifact runs through the default launcher: registry, admission and spawn. */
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
  const images = new ThreadImageWorkers()
  const restore = images.install()
  const errors: string[] = []
  const runtime = createThreadRuntime(local, errors)
  // The ledger is the page's: in one realm, earlier runs' backings and debt may still show.
  const before = runtime.sharedMemory.snapshot()
  const earlier = new Set(before.sharedGuests.map((backing) => backing.id))
  const backings = () =>
    runtime.sharedMemory.snapshot().sharedGuests.filter((backing) => !earlier.has(backing.id))
  try {
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "c-threads",
        programs: [{ path: EXECUTABLE, source: async () => source }],
      }),
    ])
    const pair = selected === "pair"
    const processes = pair ? 2 : 1
    const options = pair ? await cwdHandshake(runtime.filesystem) : {}
    const result = await bounded(
      runtime.spawn(EXECUTABLE, [selected], options).result,
      "C Runtime exit deadline",
    )
    const output = new TextDecoder().decode(result.stdout.bytes)
    const stderr = new TextDecoder().decode(result.stderr.bytes)
    if (pair && result.exit?.kind === "exited" && result.exit.code === 0)
      await checkMovedNote(runtime.filesystem)
    await eventually(
      () => backings().every((item) => item.phase === "awaiting-collection"),
      "C Runtime backing retirement deadline",
    )
    const sharedGuests = backings()
    await bounded(runtime.dispose(), "C Runtime disposal deadline")
    const snapshot = runtime.sharedMemory.snapshot()
    const expectedChildren = selected === "repeat" ? 16 : 2
    const debt = controlDebt(before, snapshot)
    const workers = {
      workers: images.created.length,
      stopped: images.created.filter((worker) => images.stopped.has(worker)).length,
      threadImages: images.threadImages,
      started: images.started.size,
      returned: images.returned.size,
      memories: images.memories.size,
      tids: Array.from(images.tids.values()),
    }
    const cleanExit =
      result.exit?.kind === "exited" && result.exit.code === 0 && output === "c-threads-ok\n"
    const everyChildThreadReturned =
      workers.threadImages === expectedChildren &&
      workers.started === expectedChildren &&
      workers.returned === expectedChildren &&
      workers.tids.every((tid) => tid !== 1)
    const sharedGuestAwaitingCollection =
      workers.memories === processes &&
      sharedGuests.length === processes &&
      sharedGuests.every(
        (item) =>
          item.initialPages === BACKING.initialPages &&
          item.actualMaximumPages === BACKING.actualMaximumPages &&
          item.sourceMaximumPages === BACKING.sourceMaximumPages &&
          item.chargedBytes === BACKING.chargedBytes &&
          item.phase === "awaiting-collection" &&
          item.fence === "passed" &&
          item.aliases.reserved === 0 &&
          item.aliases.retained === 0 &&
          item.aliases.transferred === 0,
      )
    const cleanTeardown =
      workers.stopped === workers.workers && runtime.disposed && debt.passed && errors.length === 0
    const sameDocumentControl =
      control.documentNonce === documentIdentity.nonce &&
      control.url === (globalThis.location?.href ?? "Bun")
    const passed =
      cleanExit &&
      everyChildThreadReturned &&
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
      exit: result.exit,
      output,
      stderr,
      expectedChildren,
      ...workers,
      currentGuestBytes: Array.from(images.memories, (memory) => memory.buffer.byteLength),
      minimumGuestBytes: BACKING.initialPages * PAGE,
      sharedGuests,
      debtBytes: snapshot.debtBytes,
      controlDebts: debt.controlDebts,
      errors,
      compilerInvoked: false,
      runtimeDisposed: runtime.disposed,
      isolated: globalThis.crossOriginIsolated ?? false,
    }
  } finally {
    await teardown(runtime, images, restore)
  }
}

/** Dispose the runtime, then stop any Worker it left and restore the Worker constructor. */
async function teardown(
  runtime: ReturnType<typeof createThreadRuntime>,
  images: ThreadImageWorkers,
  restore: () => void,
): Promise<void> {
  try {
    await bounded(runtime.dispose(), "C Runtime final disposal deadline")
  } finally {
    for (const worker of images.created) if (!images.stopped.has(worker)) worker.terminate()
    restore()
  }
}
