import type { ConsoleMessage, Worker } from "playwright"

export const OperationPhase = {
  startup: "runtime startup",
  programs: "program preload",
  reader: "pipe reader",
  ready: "ready pipe",
  interrupt: "SIGINT",
  abrupt: "abrupt termination",
  audit: "authority reports",
  measurements: "measurements",
  result: "result",
  disposing: "disposing",
  disposed: "disposed",
} as const

const phasePrefix = "operation phase: "
const caughtPrefix = "operation caught: "
const detailLimit = 240
const errorLimit = 3
const workerLimit = 8

export function operationStep(phase: (typeof OperationPhase)[keyof typeof OperationPhase]) {
  return phasePrefix + phase
}

export function operationCaught(message: string) {
  return caughtPrefix + message.slice(0, detailLimit)
}

interface PageState {
  workers(): readonly Pick<Worker, "url">[]
  isClosed(): boolean
}

export class OperationPageLog {
  readonly workers = { created: 0, closed: 0 }
  readonly errors: string[] = []
  private phase = "awaiting page module"
  private caught?: { phase: string; error: string }
  private browserError?: string
  crashed = false
  requestFailure?: string

  constructor(
    private readonly options: { mode: "on" | "off"; controls: boolean; audit: boolean },
  ) {}

  observe(message: Pick<ConsoleMessage, "worker" | "text" | "type">) {
    const text = message.text()
    if (message.type() === "error") this.browserError = text.slice(0, detailLimit)
    if (message.type() !== "log" || message.worker()) return
    if (text.startsWith(phasePrefix))
      this.phase = text.slice(phasePrefix.length).slice(0, detailLimit)
    if (text.startsWith(caughtPrefix)) {
      this.caught = {
        phase: this.phase,
        error: text.slice(caughtPrefix.length).slice(0, detailLimit),
      }
    }
  }

  report(page?: PageState) {
    // Playwright maintains the live list locally, even if the renderer has stopped responding.
    const live = page
      ?.workers()
      .slice(0, workerLimit)
      .map((worker) => worker.url().slice(0, detailLimit))
    return JSON.stringify({
      operationPage: this.options,
      phase: this.phase,
      caught: this.caught,
      errors: this.errors.slice(0, errorLimit).map((error) => error.slice(0, detailLimit)),
      browserError: this.browserError,
      requestFailure: this.requestFailure?.slice(0, detailLimit),
      closed: page?.isClosed(),
      crashed: this.crashed,
      workers: { ...this.workers, live },
    })
  }
}

export async function runOperation<T>(
  run: () => Promise<T>,
  cleanup: readonly (() => unknown)[],
  report?: () => string,
  write: (line: string) => void = console.error,
): Promise<T> {
  type Outcome = { result: T } | { error: unknown }

  function failed(error: unknown, prior?: Outcome): Outcome {
    const primary = prior && "error" in prior ? prior : undefined
    try {
      if (primary) write("Operation cleanup failed: " + String(error).slice(0, detailLimit))
      else if (report) write(report())
    } catch {
      // A failed diagnostic must not replace the original error or skip teardown.
    }
    return primary ?? { error }
  }

  let outcome: Outcome
  try {
    outcome = { result: await run() }
  } catch (error) {
    outcome = failed(error)
  }
  for (const close of cleanup) {
    try {
      await close()
    } catch (error) {
      outcome = failed(error, outcome)
    }
  }
  if ("error" in outcome) throw outcome.error
  return outcome.result
}
