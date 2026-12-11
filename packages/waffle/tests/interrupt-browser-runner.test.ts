import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import {
  cleanupInterruptResources,
  finishInterruptCleanup,
  openUnlessTornDown,
  type InterruptCleanupResult,
} from "../testing/interrupt-browser-runner-control"

test("a never-resolving page evaluation has bounded grace, then real resources close and a failure report is persisted", async () => {
  let scratch: string | undefined,
    reportScratch: string | undefined,
    server: ReturnType<typeof Bun.serve> | undefined
  const calls: string[] = []
  let results: InterruptCleanupResult[] = [],
    port = 0
  // Teardown exists before setup and repeats safely if the regression itself fails.
  try {
    const scratchRoot = existsSync("/work/tmp") ? "/work/tmp" : tmpdir()
    scratch = await mkdtemp(join(scratchRoot, "bun-wasm-interrupt-cleanup-"))
    reportScratch = await mkdtemp(join(scratchRoot, "bun-wasm-interrupt-report-"))
    await Bun.write(join(scratch, "fixture"), "task-owned")
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      reusePort: false,
      fetch: () => new Response("task-owned"),
    })
    port = server.port!
    // The evaluation never settles, so returning at all shows its grace was bounded.
    await finishInterruptCleanup(
      async () => {
        results = await cleanupInterruptResources([
          {
            name: "pageRescue",
            timeoutMs: 20,
            run: () => {
              calls.push("evaluate")
              return new Promise<void>(() => {})
            },
          },
          {
            name: "browserClosed",
            run: () => {
              calls.push("physical close")
            },
          },
          {
            name: "listenerStopped",
            run: () => {
              server!.stop(true)
            },
          },
          { name: "scratchRemoved", run: () => rm(scratch!, { recursive: true, force: true }) },
        ])
      },
      async () => {
        await Bun.write(
          join(reportScratch!, "failure.json"),
          JSON.stringify({ error: "deadline exceeded", cleanup: results }),
        )
      },
    )
    expect(calls).toEqual(["evaluate", "physical close"])
    expect(results[0]!.ok).toBe(false)
    expect(results[0]!.error).toContain("20 ms")
    expect(results.slice(1).every((result) => result.ok)).toBe(true)
    expect(await Bun.file(join(scratch, "fixture")).exists()).toBe(false)
    const probe = Bun.serve({
      hostname: "127.0.0.1",
      port,
      reusePort: false,
      fetch: () => new Response("rebound"),
    })
    probe.stop(true)
    const durable = await Bun.file(join(reportScratch, "failure.json")).json()
    expect(durable.error).toBe("deadline exceeded")
    expect(durable.cleanup[0].ok).toBe(false)
  } finally {
    server?.stop(true)
    if (scratch) await rm(scratch, { recursive: true, force: true })
    if (reportScratch) await rm(reportScratch, { recursive: true, force: true })
  }
})

test("one rejected physical cleanup does not skip later cleanup or durable failure output", async () => {
  const calls: string[] = []
  let persisted = false
  const results = await cleanupInterruptResources([
    {
      name: "browserClosed",
      run: () => {
        throw new Error("close failed")
      },
    },
    {
      name: "listenerStopped",
      run: () => {
        calls.push("listener")
      },
    },
    {
      name: "scratchRemoved",
      run: () => {
        calls.push("scratch")
      },
    },
  ])
  expect(results.map((result) => result.ok)).toEqual([false, true, true])
  expect(calls).toEqual(["listener", "scratch"])
  await expect(
    finishInterruptCleanup(
      async () => {
        throw new Error("cleanup failed")
      },
      async () => {
        persisted = true
      },
    ),
  ).rejects.toThrow("cleanup failed")
  expect(persisted).toBe(true)
})

test("a browser launch never starts once teardown began, and one that finishes during teardown is closed", async () => {
  const events: string[] = []
  let tornDown = true
  const resource = () => ({
    close: async () => {
      events.push("close")
    },
  })
  const opener = async () => {
    events.push("open")
    return resource()
  }
  await expect(openUnlessTornDown(() => tornDown, opener)).rejects.toThrow(
    "requested during teardown",
  )
  expect(events).toEqual([])

  tornDown = false
  let finishOpen!: () => void
  const opening = openUnlessTornDown(
    () => tornDown,
    () =>
      new Promise<ReturnType<typeof resource>>((resolve) => {
        events.push("open")
        finishOpen = () => resolve(resource())
      }),
  )
  tornDown = true
  finishOpen()
  await expect(opening).rejects.toThrow("completed during teardown")
  expect(events).toEqual(["open", "close"])

  tornDown = false
  const opened = await openUnlessTornDown(() => tornDown, opener)
  expect(events).toEqual(["open", "close", "open"])
  await opened.close()
})
