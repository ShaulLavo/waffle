import { expect, test } from "bun:test"
import { mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bounded } from "../../testing/page-runner/driver.js"
import { heartbeatBudgetMs } from "../../testing/page-runner/protocol.js"
import { PeerDriverFixture } from "./peer-driver-fixture.js"
import type { Stage } from "../../testing/page-runner/stall-diagnostics.js"
import {
  runPageSuite,
  type SuiteAdapter,
  type SuiteResult,
} from "../../testing/page-runner/suite-host.js"

const marker = "HELD_PROBE_PREDECESSOR"
/** The suite's one case; a failure on its own document is recorded under this group. */
const caseId = "peer"
/** Once losing the case's heartbeat leads to the hold, the host loses it this soon. */
const lostHeartbeatMs = 40
/** A host pause well past the lost-heartbeat budget, as a loaded runner or a full collection causes. */
const hostPauseMs = 5 * lostHeartbeatMs
type Hold = "probe" | "predecessor"
/** The probe holds the transport itself, or waits queued behind the held predecessor command. */
const probeStage: Record<Hold, Stage> = { probe: "started", predecessor: "queued" }
/** The held call's signal ends on the probe's own deadline, or on the case's recorded deadline. */
const heldAbort: Record<Hold, Partial<Error>> = {
  probe: { name: "TimeoutError" },
  predecessor: { message: "heartbeat-lost" },
}
/** Every other deadline the collector can record. None may fire: the case's own body deadline
 * caps the held probe and its teardown, and these budgets are hang caps. */
const otherDeadlines = [
  "run-timeout",
  "result-timeout",
  "no-hello",
  "no-case-ready",
  "group-timeout",
  "teardown-report-timeout",
  "case-hang",
]
/** Bounds the test's own waits; the suite's budgets, not these, decide each outcome. */
const hangCapMs = 10_000
/** Above the test's three sequential hang caps, so a hang fails with its own label. */
const testTimeoutMs = 4 * hangCapMs

class ProbeDriver extends PeerDriverFixture {
  readonly entered = Promise.withResolvers<AbortSignal>()
  readonly response = Promise.withResolvers<void>()
  readonly responded = Promise.withResolvers<void>()
  armed = false
  /** Set once a lost heartbeat leads to the hold; only then may the host lose it. */
  silent = false
  responseReturned = false
  dispatches = 0
  private waiting = false
  constructor(readonly hold: Hold) {
    super()
  }
  private async waitForResponse(signal: AbortSignal | undefined): Promise<void> {
    if (this.waiting) return
    if (!signal) throw new Error("Held transport has no abort signal")
    this.waiting = true
    this.silent = true
    this.entered.resolve(signal)
    await this.response.promise
    this.responseReturned = true
    this.responded.resolve()
  }
  override async handles(signal?: AbortSignal): Promise<string[]> {
    this.dispatches++
    if (this.armed && this.hold === "probe") await this.waitForResponse(signal)
    return super.handles()
  }
  override async selectWindow(handle: string): Promise<void> {
    this.dispatches++
    await super.selectWindow(handle)
  }
  override async handle(): Promise<string> {
    this.dispatches++
    return super.handle()
  }
  override async url(): Promise<string> {
    this.dispatches++
    return super.url()
  }
  override async script(source: string, signal?: AbortSignal): Promise<unknown> {
    this.dispatches++
    const answer = await super.script(source)
    if (this.armed && this.hold === "predecessor" && source.includes(marker))
      await this.waitForResponse(signal)
    return answer
  }
}

/**
 * The case document's lost heartbeat is the first and only recorded deadline, so the case's body
 * deadline ends the run with the liveness probe either holding the transport or queued behind it.
 */
function expectProbeOutcome(
  hold: Hold,
  signal: AbortSignal,
  result: SuiteResult,
  peerHandle: string | undefined,
): void {
  const [first] = result.failures
  expect(first).toMatchObject({
    group: caseId,
    category: "heartbeat-lost",
    detail: "Host case infrastructure deadline",
  })
  // Only a peer document's failure names its document. Once the budget tightens it covers both of
  // the case's documents, so under load the peer can miss a heartbeat before the case document is
  // checked; the probe then targets the peer and the hold is the same. No other document may.
  expect([undefined, peerHandle]).toContain(first?.document?.handle)
  const deadlines = result.failures.filter((failure) => otherDeadlines.includes(failure.category))
  expect(deadlines).toEqual([])
  const probe = result.diagnostics.current.queue.active.find(
    (entry) => entry.facts.purpose === "liveness-probe",
  )
  expect(probe?.stages.at(-1)?.stage).toBe(probeStage[hold])
  expect(signal.reason).toMatchObject(heldAbort[hold])
}
async function heldProbe(hold: Hold, pauseMs: number): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "peer-probe-"))
  const driver = new ProbeDriver(hold)
  let peerHandle: string | undefined
  const adapter: SuiteAdapter<null> = {
    suite: "probe-deadline",
    inventory: () => [
      {
        id: caseId,
        label: caseId,
        request: () => null,
        async drive(host) {
          // Blocks the whole process before the case arms its hold, heartbeats included.
          const resumeAt = performance.now() + pauseMs
          while (performance.now() < resumeAt);
          await host.openPeer()
          const document = driver.windows.get(driver.selected)
          if (!document) throw new Error("Coordinator document missing")
          expect(document.config.role).toBe("case")
          peerHandle = Array.from(driver.windows).find(
            ([, peer]) => peer?.config.role === "peer",
          )?.[0]
          expect(peerHandle).toBeDefined()
          // Stopping only fulfills: the heartbeat catches its own failures and the control drain only resolves.
          void document.reporter.stop()
          driver.armed = true
          if (hold === "probe") driver.silent = true
          if (hold === "predecessor") return host.script(`return '${marker}';`)
          await host.sleep(10_000)
          return true
        },
      },
    ],
    assets: async () => ({}),
    policy: { listIds: () => [caseId], check() {} },
    budgets: () => ({
      hello: 5_000,
      // The runner reads this at each deadline check. A host pause must not lose the heartbeat
      // before the loss leads to the hold: that runs the single liveness probe unarmed, or aborts
      // the body before it arms the hold or dispatches the held predecessor script.
      get heartbeat() {
        return driver.silent ? lostHeartbeatMs : heartbeatBudgetMs
      },
      // The case ends on its body deadline, which starts with the case body, so server start,
      // bootstrap and a cold JIT cannot use it up. Hello and run are hang caps.
      case: 800,
      group: 10_000,
      run: 10_000,
    }),
  }
  let running: ReturnType<typeof runPageSuite> | undefined
  let completedDispatches: number | undefined
  let entered = false
  try {
    running = runPageSuite(adapter, () => driver, {
      resultPath: join(root, "result.json"),
      scratchRoot: root,
      cleanupTimeoutMs: 40,
    })
    const signal = await bounded(driver.entered.promise, hangCapMs, "held transport entry")
    entered = true
    const result = await bounded(running, hangCapMs, "bounded probe result")
    expect(signal.aborted).toBe(true)
    expectProbeOutcome(hold, signal, result, peerHandle)
    expect(driver.responseReturned).toBe(false)
    expect(result.exit).toBe(2)
    expect(result.runComplete).toBe(false)
    expect(result.cleanup.scratch.status).toBe("unconfirmed")
    expect(
      result.failures.some((failure) => failure.detail.includes("settlement unconfirmed")),
    ).toBe(true)
    expect(driver.stopCalls).toBe(1)
    expect(driver.navigations).toBe(3)
    const retained = result.cleanup.scratch.detail.match(/Retained (.+), consumers/)?.[1]
    expect(retained).toBeDefined()
    if (!retained) throw new Error("Missing retained scratch identity")
    expect((await stat(retained)).isDirectory()).toBe(true)
    completedDispatches = driver.dispatches
  } finally {
    driver.response.resolve()
    await bounded(running?.catch(() => {}) ?? Promise.resolve(), hangCapMs, "released test run")
    if (entered) await driver.responded.promise
    await Bun.sleep(0)
    await driver.stop()
    await rm(root, { recursive: true, force: true })
  }
  expect(driver.dispatches).toBe(completedDispatches)
}
for (const hold of ["probe", "predecessor"] as const)
  for (const pauseMs of [0, hostPauseMs]) {
    const paused = pauseMs ? ` after a ${pauseMs} ms host pause` : ""
    test(
      `probe timeout reaches teardown while ${hold} transport remains owned${paused}`,
      () => heldProbe(hold, pauseMs),
      testTimeoutMs,
    )
  }
