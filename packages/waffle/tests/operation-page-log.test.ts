import { expect, test } from "bun:test"
import {
  OperationPageLog,
  OperationPhase,
  operationCaught,
  operationStep,
  runOperation,
} from "./operation-page-log.js"

const enabled = { mode: "on", controls: true, audit: false } as const

function message(text: string, type: "log" | "error" = "log") {
  return { text: () => text, type: () => type, worker: () => null }
}

test("a blocked disposal retains the caught error and live workers before context close", async () => {
  const log = new OperationPageLog(enabled)
  const timeout = new Error("selector timeout")
  const lines: string[] = []
  const live = [{ url: () => "/preview1-worker.ts" }]
  const page = { workers: () => live, isClosed: () => false }
  const run = runOperation(
    async () => {
      log.workers.created = 2
      log.workers.closed = 1
      log.observe(message(operationStep(OperationPhase.reader)))
      log.observe(message(operationCaught("pipe assertion")))
      log.observe(message(operationStep(OperationPhase.disposing)))
      log.observe(message("unrelated"))
      log.observe(message("load failed", "error"))
      log.errors.push("uncaught")
      throw timeout
    },
    [
      () => {
        live.length = 0
        log.workers.closed++
      },
    ],
    () => log.report(page),
    (line) => lines.push(line),
  )
  await expect(run).rejects.toBe(timeout)
  expect(live).toEqual([])
  expect(lines).toHaveLength(1)
  expect(JSON.parse(lines[0]!)).toEqual({
    operationPage: enabled,
    phase: "disposing",
    caught: { phase: "pipe reader", error: "pipe assertion" },
    errors: ["uncaught"],
    browserError: "load failed",
    closed: false,
    crashed: false,
    workers: { created: 2, closed: 1, live: ["/preview1-worker.ts"] },
  })
})

test("startup evidence belongs to one page and bounds noisy errors and worker URLs", () => {
  const log = new OperationPageLog({ ...enabled, audit: true })
  const large = "x".repeat(10000)
  log.observe(message(operationStep(OperationPhase.startup)))
  log.observe(message(operationCaught(large)))
  log.observe(message(large, "error"))
  const workers = Array.from({ length: 40 }, () => ({ url: () => large }))
  for (const worker of workers) log.errors.push(worker.url())
  const report = log.report({ workers: () => workers, isClosed: () => true })
  const data = JSON.parse(report)
  expect(data.phase).toBe("runtime startup")
  expect(data.closed).toBe(true)
  expect(data.operationPage.audit).toBe(true)
  expect(data.workers.live).toHaveLength(8)
  expect(data.errors).toHaveLength(3)
  expect(report).not.toContain("x".repeat(241))
  const next = new OperationPageLog({ mode: "off", controls: false, audit: false })
  const startup = JSON.parse(next.report())
  expect(startup.operationPage.mode).toBe("off")
  expect(startup.phase).toBe("awaiting page module")
  expect(startup.errors).toEqual([])
  expect(startup.caught).toBeUndefined()
})

test("diagnostic and cleanup faults preserve the first failure and all three closes", async () => {
  const primary = new Error("page failed")
  const order: string[] = []
  const broken = () => {
    throw new Error("stderr unavailable")
  }
  const close = (name: string) => async () => {
    order.push(name)
    throw new Error(name)
  }
  const run = runOperation(
    () =>
      runOperation(
        () => Promise.reject(primary),
        [close("context"), close("server")],
        broken,
        broken,
      ),
    [close("browser")],
    undefined,
    broken,
  )
  await expect(run).rejects.toBe(primary)
  expect(order).toEqual(["context", "server", "browser"])
})

test("a cleanup failure still fails a successful page and success emits nothing", async () => {
  const result = { ok: true }
  const lines: string[] = []
  const execute = (close: () => void) =>
    runOperation(
      () => Promise.resolve(result),
      [close],
      () => "page evidence",
      (line) => lines.push(line),
    )
  await expect(execute(() => {})).resolves.toBe(result)
  expect(lines).toEqual([])
  const failure = new Error("context close")
  await expect(
    execute(() => {
      throw failure
    }),
  ).rejects.toBe(failure)
  expect(lines).toEqual(["page evidence"])
})
