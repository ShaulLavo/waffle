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
