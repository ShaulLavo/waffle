import {
  observationModule,
  awaitObservationBarrier,
} from "./fixtures/process-observation-controls.ts"
import { expect, test } from "bun:test"
import { ExecutableRegistry } from "../proc/registry.ts"
import { ProcessIdentityAllocator } from "../proc/identity.ts"
import { ProcessTable } from "../proc/table.ts"
import { BrowserProcessBroker } from "../browser/process-broker.ts"
import { outcomeWord, readOutcome, serializeOutcome } from "../proc/outcome.ts"
import { captureProcessObserver } from "../proc/observation.ts"
import { testReservations } from "./fixtures/shared-memory-platform.ts"
import { noRootRecord } from "./fixtures/unused-process-filesystem.js"

for (const activation of ["lazy", "activated"] as const) {
  test(`standalone external root preserves aliases and its one token through ${activation} adoption`, async () => {
    const identities = new ProcessIdentityAllocator()
    const table = new ProcessTable(identities)
    const canonical = outcomeWord()
    const native = Promise.withResolvers<void>()
    let calls = 0
    const broker = new BrowserProcessBroker({
      reservations: testReservations(),
      identities,
      table,
      registry: new ExecutableRegistry(),
      filesystem: {
        serveKernelEndpoints: () => Promise.resolve(),
        initProcessCwd: noRootRecord,
        connect() {
          throw new Error("unused")
        },
        revoke() {},
        reap() {},
        async quiesce() {},
      },
      launch() {
        throw new Error("unused")
      },
      onError() {},
    })
    const pid = broker.reserveRoot(
      { outcome: canonical },
      {
        stop() {
          calls++
          return native.promise
        },
      },
    )
    const transfer = broker.rootObservation(pid)
    const observer = captureProcessObserver(transfer)
    try {
      expect(transfer.kind).toBe("standalone")
      if (activation === "activated") {
        const supervisor = await broker.ready()
        expect(supervisor.get(pid)!.observation).toBe(transfer)
        expect(supervisor.get(pid)!.outcome).toBe(canonical)
      }
      await broker.rootExit(pid, 137)
      expect(observer.read()).toEqual({
        kind: "selected",
        result: { kind: "exited", code: 137, status: 137 },
      })
      const disposing = broker.dispose()
      await awaitObservationBarrier(() => calls === 1)
      expect(observer.read().kind).toBe("selected")
      native.resolve()
      await disposing
      expect(observer.read()).toEqual({ kind: "terminated" })
      expect(readOutcome(canonical)).toEqual({ kind: "exited", code: 137, status: 137 })
      expect(calls).toBe(1)
    } finally {
      native.resolve()
      await broker.dispose()
    }
  })
}

test("thread bootstrap rejects a producer word that differs from its standalone observation", async () => {
  const { admitProcessObservation } = await import("../proc/observation.ts")
  const { bootstrapGuestWorker } = await import("../thread/guest-worker.ts")
  const canonical = outcomeWord()
  const observation = admitProcessObservation(1, canonical)
  const channel = new MessageChannel()
  const reports: unknown[] = []
  try {
    await expect(
      bootstrapGuestWorker(
        {
          module: observationModule,
          memory: new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }),
          thread: { directory: "test", pid: 1, tid: 1 },
          entry: { kind: "initial" },
          args: [],
          env: {},
          observation,
          outcome: serializeOutcome(outcomeWord()),
          signal: new SharedArrayBuffer(4),
          waits: new SharedArrayBuffer(12),
          lane: { port: channel.port1, reply: new SharedArrayBuffer(16) },
        },
        {
          postMessage: (event) => reports.push(event),
          addEventListener() {},
          removeEventListener() {},
        },
      ),
    ).rejects.toThrow("Process observation differs from its canonical outcome")
    expect(reports).toEqual([])
    expect(readOutcome(canonical)).toBeNull()
  } finally {
    channel.port1.close()
    channel.port2.close()
  }
})
