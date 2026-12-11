import { createRuntime, type Runtime, type RuntimeOptions } from "../../runtime.js"
import { BrowserProcessBroker } from "../../browser/process-broker.js"
import { inProcessOwner } from "../owner-page-helpers.js"
import { startApp } from "./app-launch.js"
import { supervisedHost, type SupervisedHost } from "../support/process-host.js"
import { kernelWorkerClass } from "./runtime-kernel-worker.js"

export const runtimeStopControlPath = import.meta.filename

function failureFor(kind: string): unknown {
  switch (kind) {
    case "undefined":
      return undefined
    case "null":
      return null
    case "false":
      return false
    case "zero":
      return 0
    case "empty":
      return ""
    case "object":
      return Object.freeze({ failure: "original stop" })
    default:
      return new Error("original stop failed")
  }
}

/** The disposal's rejection keeps the original failure first, and alone when nothing else failed. */
function carriesFailure(
  mode: string,
  reason: unknown,
  failure: unknown,
  siblingFailure: unknown,
): boolean {
  if (mode === "multiple")
    return (
      reason instanceof AggregateError &&
      reason.errors.length === 2 &&
      Object.is(reason.errors[0], failure) &&
      Object.is(reason.errors[1], siblingFailure)
    )
  if (mode !== "adapter" && mode !== "late") return Object.is(reason, failure)
  // The process broker owns the adapter's physical stop, so its own disposal fails with it.
  const cleanup = reason instanceof AggregateError ? reason.errors[1] : undefined
  return (
    reason instanceof AggregateError &&
    reason.errors.length === 2 &&
    Object.is(reason.errors[0], failure) &&
    cleanup instanceof AggregateError &&
    cleanup.errors.length > 0 &&
    cleanup.errors.every((error) => Object.is(error, failure))
  )
}

async function observe(pending: Promise<void>) {
  return pending.then(
    () => ({ status: "fulfilled" as const }),
    (reason: unknown) => ({ status: "rejected" as const, reason }),
  )
}

function hostFactory(
  events: string[],
  reports: unknown[],
  hostJoin: Promise<void>,
  started: () => void,
): NonNullable<RuntimeOptions["processHost"]> {
  /** The page's broker, whose own disposal also joins `hostJoin`. */
  class JoinedBroker extends BrowserProcessBroker {
    override dispose(): Promise<void> {
      events.push("host:stop")
      started()
      return super.dispose().then(() => hostJoin)
    }
  }
  return (options) => new JoinedBroker({ ...options, onError: (error) => reports.push(error) })
}

async function launchAdapter(
  runtime: Runtime,
  host: SupervisedHost,
  stop: () => Promise<void>,
  late: boolean,
) {
  const admitted = Promise.withResolvers<void>()
  const launchGate = Promise.withResolvers<void>()
  const { starting } = await startApp(runtime, host, async () => {
    admitted.resolve()
    if (late) await launchGate.promise
    return { terminate: stop }
  })
  await admitted.promise
  if (!late) await starting
  return { starting, release: () => launchGate.resolve() }
}

async function run(mode: string, failure: unknown) {
  const events: string[] = []
  const originalWorker = globalThis.Worker
  globalThis.Worker = kernelWorkerClass({
    seed: ["/app"],
    onStop() {
      if (Reflect.get(globalThis, Symbol.for("waffle.runtime.owner")) === undefined)
        throw new Error("Page ownership released before filesystem stop")
      events.push("filesystem:stop")
    },
  }) as unknown as typeof Worker
  try {
    return await exercise(mode, failure, events)
  } finally {
    globalThis.Worker = originalWorker
  }
}

async function exercise(mode: string, failure: unknown, events: string[]) {
  const originalStop = Promise.withResolvers<void>()
  const siblingStop = Promise.withResolvers<void>()
  const stopStarted = Promise.withResolvers<void>()
  const siblingStarted = Promise.withResolvers<void>()
  const siblingFailure = new Error("sibling stop failed")
  const hostJoin = mode === "host" ? originalStop.promise : Promise.resolve()
  const reports: unknown[] = []
  const host = supervisedHost(
    hostFactory(events, reports, hostJoin, mode === "host" ? stopStarted.resolve : () => {}),
  )
  const runtime = createRuntime({
    workers: { fs: "https://example.test/fs.js", processOwner: inProcessOwner().source },
    filesystem: { storage: "memory" },
    processHost: host.processHost,
  })
  const token = Reflect.get(globalThis, Symbol.for("waffle.runtime.owner"))
  const originalConsumer = {
    filesystem: runtime.filesystem.createIdentity(),
    revoke() {
      events.push("consumer:revoke")
      release()
      releaseSibling()
    },
    stop() {
      events.push("consumer:stop")
      stopStarted.resolve()
      release()
      releaseSibling()
      if (mode === "sync") throw failure
      return originalStop.promise
    },
  }
  const release = runtime.retainConsumer(originalConsumer)
  const releaseSibling = runtime.retainConsumer({
    filesystem: runtime.filesystem.createIdentity(),
    revoke() {
      events.push("sibling:revoke")
    },
    stop() {
      events.push("sibling:stop")
      siblingStarted.resolve()
      return siblingStop.promise
    },
  })
  originalConsumer.stop = () => {
    throw new Error("replacement stop ran")
  }
  if (mode === "host" || mode === "adapter" || mode === "late") release()
  if (mode !== "inactive") await runtime.processes()
  const launch =
    mode === "adapter" || mode === "late"
      ? await launchAdapter(
          runtime,
          host,
          () => {
            events.push("adapter:stop")
            stopStarted.resolve()
            return originalStop.promise
          },
          mode === "late",
        )
      : undefined
  const disposal = runtime.dispose()
  const result = observe(disposal)
  release()
  releaseSibling()
  launch?.release()
  await launch?.starting
  await siblingStarted.promise
  if (mode === "host") siblingStop.resolve()
  await stopStarted.promise
  const retainedWhilePending =
    !events.includes("filesystem:stop") &&
    Reflect.get(globalThis, Symbol.for("waffle.runtime.owner")) === token
  if (mode === "multiple") siblingStop.reject(siblingFailure)
  else siblingStop.resolve()
  await observe(siblingStop.promise)
  if (mode === "success") originalStop.resolve()
  else if (mode !== "sync") originalStop.reject(failure)
  const settled = await result
  const repeated = await observe(runtime.dispose())
  let guardHeld = false
  let next: Runtime | undefined
  try {
    next = createRuntime({
      workers: { fs: "https://example.test/fs.js" },
      filesystem: { storage: "memory" },
    })
  } catch (error) {
    guardHeld = error instanceof Error && /live page runtime/.test(error.message)
  }
  const sameToken = Reflect.get(globalThis, Symbol.for("waffle.runtime.owner")) === token
  await next?.dispose()
  return {
    rejected: settled.status === "rejected",
    sameFailure:
      settled.status === "rejected" &&
      carriesFailure(mode, settled.reason, failure, siblingFailure),
    sameRejection:
      settled.status === "rejected" &&
      repeated.status === "rejected" &&
      Object.is(settled.reason, repeated.reason),
    sameDisposal: runtime.dispose() === disposal,
    retainedWhilePending,
    guardHeld,
    sameToken,
    events,
    // The broker reports an adapter's failed physical stop, then its own cleanup failure.
    reports: reports.map((report) => {
      if (Object.is(report, failure)) return "failure"
      if (
        report instanceof AggregateError &&
        report.errors.length > 0 &&
        report.errors.every((error) => error === failure)
      )
        return "cleanup"
      return "other"
    }),
  }
}

if (import.meta.main) {
  const result = await run(process.argv[2] ?? "consumer", failureFor(process.argv[3] ?? "error"))
  console.log(JSON.stringify(result))
}
