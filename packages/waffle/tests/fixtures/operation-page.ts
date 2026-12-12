import { createRuntime, type Runtime } from "../../index.js"
import { OPERATION_BYTES } from "../../browser/operations/cells.js"
import type { OperationDiagnostics, OperationImage } from "../../browser/operations/types.js"
import { OperationPhase, operationCaught, operationStep } from "../operation-page-log.js"
import type { IntrinsicsReport } from "./process-intrinsics.js"

const decoder = new TextDecoder()
const encoder = new TextEncoder()
const piped = "Pipe output.\n"
const deadlineMs = 15_000
const executable = "/usr/bin/pipe-reader"
const workers: Worker[] = []
declare global {
  interface Window {
    waitForOperationWorkerClose(number: number): Promise<void>
  }
}
const NativeWorker = Worker
const auditReports: IntrinsicsReport[] = []
globalThis.Worker = class extends NativeWorker {
  constructor(url: string | URL, options?: WorkerOptions) {
    super(url, options)
    if (!String(url).includes("preview1-worker")) return
    workers.push(this)
    this.addEventListener("message", ({ data }) => {
      if (data?.type === "operation-authority-audit") auditReports.push(data.report)
    })
  }
}

function ok(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(detail)
}
function equal(actual: unknown, expected: unknown, detail: string) {
  ok(Object.is(actual, expected), `${detail}: ${JSON.stringify({ actual, expected })}`)
}
async function until<T>(probe: () => T | undefined | false, label: string): Promise<T> {
  const deadline = performance.now() + deadlineMs
  for (;;) {
    const value = probe()
    if (value !== undefined && value !== false) return value
    ok(performance.now() < deadline, "Timed out waiting for " + label)
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}
function recording(
  runtime: Runtime,
): Extract<OperationDiagnostics, { status: "recording" }> | undefined {
  const snapshot = runtime.operationDiagnostics?.()
  if (snapshot?.status === "recording") return snapshot
}
function row(runtime: Runtime, pid: number): OperationImage | undefined {
  const snapshot = recording(runtime)
  return (
    snapshot?.owned.find((image) => image.pid === pid) ??
    snapshot?.departed.find((image) => image.pid === pid)
  )
}

/** A command whose stdin is a pipe the page writes into and closes. */
async function spawn(runtime: Runtime, input = true) {
  const service = await runtime.processes()
  const known = new Set(service.startStates().map((state) => state.pid))
  let writer!: ReadableStreamDefaultController<Uint8Array>
  // The command cancels its stdin stream when it ends before reading to end of file.
  let closed = false
  const stdin = new ReadableStream<Uint8Array>({
    start(controller) {
      writer = controller
    },
    cancel() {
      closed = true
    },
  })
  let stdout = ""
  let output = Promise.withResolvers<void>()
  const command = runtime.spawn(executable, [], {
    stdin: input ? stdin : undefined,
    stdout: {
      limitBytes: 0,
      onChunk(bytes) {
        stdout += decoder.decode(bytes)
        output.resolve()
        output = Promise.withResolvers()
      },
    },
  })
  const state = await until(
    () =>
      service
        .startStates()
        .find((state) => state.executable === executable && !known.has(state.pid)),
    "command reservation",
  )
  async function waitStdout(length: number) {
    const expired = Promise.withResolvers<never>()
    const timer = setTimeout(
      () => expired.reject(new Error("Timed out waiting for stdout")),
      deadlineMs,
    )
    try {
      while (stdout.length < length) await Promise.race([output.promise, expired.promise])
    } finally {
      clearTimeout(timer)
    }
  }
  return {
    pid: state.pid,
    command,
    stdout: () => stdout,
    waitStdout,
    running: () =>
      service.startStates().some((entry) => entry.pid === state.pid && entry.step === "running"),
    send(text: string) {
      writer.enqueue(encoder.encode(text))
    },
    close() {
      if (closed) return
      closed = true
      writer.close()
    },
  }
}
type Child = Awaited<ReturnType<typeof spawn>>

async function waiting(runtime: Runtime, pid: number) {
  return until(() => {
    const image = row(runtime, pid)
    return image?.pipeReadWait?.active?.phase === "waiting" ? image : undefined
  }, "pipeReadWait waiting")
}
async function exited(child: Child, kind: "exited" | "signaled", code: number) {
  const { exit } = await child.command.result
  equal(exit?.kind, kind, "guest exit kind")
  equal(exit?.code, code, "guest exit code")
}

async function positive(runtime: Runtime) {
  console.log(operationStep(OperationPhase.reader))
  const reader = await spawn(runtime)
  try {
    const parked = structuredClone(await waiting(runtime, reader.pid))
    // Reentrant reads and caller failure must leave the active snapshot intact.
    const callerError = new Error("snapshot consumer")
    try {
      // A frozen result would throw here, in place of the caller's own error.
      const active: { elapsedMs: number | null } = row(runtime, reader.pid)!.pipeReadWait!.active!
      active.elapsedMs = -1
      equal(active.elapsedMs, -1, "mutable result copy")
      equal(recording(runtime)?.owned.length, 1, "reentrant snapshot")
      throw callerError
    } catch (error) {
      equal(error, callerError, "caller exception identity")
    }
    ok(row(runtime, reader.pid)?.pipeReadWait?.active?.elapsedMs !== -1, "fresh snapshot copy")
    reader.send(piped)
    reader.close()
    await exited(reader, "exited", 0)
    equal(reader.stdout(), piped, "pipe output and EOF")
    equal(row(runtime, reader.pid)?.pipeReadWait?.latest?.phase, "completed", "pipe settled")
    // Stdin already at end of file is ready on the first scan, so the command never parks.
    console.log(operationStep(OperationPhase.ready))
    const ready = await spawn(runtime, false)
    await exited(ready, "exited", 0)
    const idle = row(runtime, ready.pid)?.pipeReadWait
    equal(idle?.completed ?? 0, 0, "a ready pipe is not a wait")
    equal(idle?.active, undefined, "a ready pipe never parks the recorder")
    return { parked, pipe: row(runtime, reader.pid), ready: row(runtime, ready.pid) }
  } finally {
    reader.close()
  }
}

async function failures(runtime: Runtime) {
  console.log(operationStep(OperationPhase.interrupt))
  const child = await spawn(runtime)
  let interrupted: OperationImage["pipeReadWait"]
  try {
    await waiting(runtime, child.pid)
    child.send("x".repeat(4096))
    await child.waitStdout(4096)
    await until(() => {
      const wait = row(runtime, child.pid)?.pipeReadWait
      return (wait?.completed === 1 && wait.active?.phase === "waiting") || undefined
    }, "second pipe park")
    // The default action ends the process from inside its wait, so the wait guard settles it.
    await child.command.signal(2)
    await exited(child, "signaled", 2)
    equal(child.stdout(), "x".repeat(4096), "SIGINT prefix")
    interrupted = row(runtime, child.pid)?.pipeReadWait
    equal(interrupted?.latest?.phase, "cancelled", "SIGINT settlement")
    equal(
      interrupted?.latest && "reason" in interrupted.latest && interrupted.latest.reason,
      "process-stop",
      "SIGINT reason",
    )
  } finally {
    child.close()
  }

  console.log(operationStep(OperationPhase.abrupt))
  const abandoned = await spawn(runtime)
  try {
    await waiting(runtime, abandoned.pid)
    const nativeClosed = window.waitForOperationWorkerClose(workers.length)
    workers.at(-1)!.terminate()
    let closed = false
    void nativeClosed.then(() => {
      closed = true
    })
    await until(() => closed || undefined, "native termination")
    await abandoned.command.kill()
    const ended = await until(
      () => recording(runtime)?.departed.find((image) => image.pid === abandoned.pid),
      "abrupt worker retirement",
    )
    equal(ended.pipeReadWait?.retirement?.phase, "retired-unconfirmed", "abrupt retirement")
    equal(ended.pipeReadWait?.cancelled, 0, "abrupt cancellation count")
    return { interrupted, abandoned: ended }
  } finally {
    abandoned.close()
  }
}

async function pair(runtime: Runtime) {
  const child = await spawn(runtime)
  try {
    // Apply the same start gate on all revisions, including the uninstrumented baseline.
    await until(() => child.running() || undefined, "pipe guest entry")
    await new Promise((resolve) => setTimeout(resolve, 5))
    const wake = performance.now()
    child.send(piped)
    await child.waitStdout(piped.length)
    const pipeMs = performance.now() - wake
    child.close()
    await exited(child, "exited", 0)
    equal(child.stdout(), piped, "timed pipe bytes")
    return { pipeMs, snapshots: timedSnapshots(runtime) }
  } finally {
    child.close()
  }
}
function timedSnapshots(runtime: Runtime) {
  const start = performance.now()
  for (let index = 0; index < 100; index++) runtime.operationDiagnostics?.()
  return (performance.now() - start) / 100
}

const search = new URL(location.href).searchParams
const observeOperations = search.get("mode") === "on"
const audit = search.has("audit")

async function auditGuestAuthority(runtime: Runtime) {
  if (!observeOperations) return undefined
  const success = await positive(runtime)
  console.log(operationStep(OperationPhase.audit))
  await until(() => auditReports.length === 2 || undefined, "guest authority audit reports")
  for (const report of auditReports) {
    ok(report.canaries.includes("Atomics.compareExchange"), "CAS canary missing")
    ok(report.canaries.includes("Atomics.load"), "load canary missing")
    equal(report.leaks.length, 0, "private buffer exposures")
  }
  return success
}
console.log(operationStep(OperationPhase.startup))
const runtime = createRuntime({
  observeOperations,
  workers: {
    fs: new URL("/fs-worker.js", location.href),
    processOwner: new URL("/process-owner-worker.js", location.href),
    notification: new URL("/notification-worker.js", location.href),
  },
  filesystem: {
    storage: "memory",
  },
  programs: {
    preload: [
      {
        name: "operation-fixtures",
        programs: [{ path: executable, wasm: new URL("/pipe-reader.wasm", location.href) }],
      },
    ],
  },
})
try {
  ok(crossOriginIsolated, "Browser page is not isolated")
  if (runtime.operationDiagnostics)
    equal(
      runtime.operationDiagnostics().status,
      observeOperations ? "empty" : "disabled",
      "before activation",
    )
  console.log(operationStep(OperationPhase.programs))
  await runtime.programs.ready
  const controls =
    observeOperations && search.has("controls") && !audit
      ? { positive: await positive(runtime), failures: await failures(runtime) }
      : undefined
  const auditResult = audit ? await auditGuestAuthority(runtime) : undefined
  const measurements = []
  const samples = audit ? -1 : Number(search.get("samples") ?? "0")
  if (!audit) console.log(operationStep(OperationPhase.measurements))
  for (let index = 0; index <= samples; index++) {
    const sample = await pair(runtime)
    if (index !== 0) measurements.push(sample)
  }
  console.log(operationStep(OperationPhase.result))
  const snapshot = runtime.operationDiagnostics?.()
  const holders = runtime.sharedMemory
    .snapshot()
    .holders.filter(
      (holder) => holder.label === "control" && holder.declaredBytes === OPERATION_BYTES,
    )
  equal(holders.length, observeOperations ? 1 : 0, "fixed diagnostics ledger charge")
  document.body.textContent = JSON.stringify({
    ok: true,
    controls,
    measurements,
    snapshot,
    holders,
    auditReports,
    auditResult,
  })
} catch (error) {
  const message = String(error)
  console.log(operationCaught(message))
  document.body.textContent = JSON.stringify({
    ok: false,
    error: message,
    stack: (error as Error).stack,
  })
} finally {
  try {
    console.log(operationStep(OperationPhase.disposing))
    await runtime.dispose()
    document.body.dataset.disposed = "true"
    console.log(operationStep(OperationPhase.disposed))
  } finally {
    document.body.dataset.done = "true"
  }
}
