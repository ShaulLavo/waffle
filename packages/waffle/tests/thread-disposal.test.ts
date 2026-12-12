import { expect, test } from "bun:test"
import { createBrokerWith, type BrokerPumpClock } from "../browser/process-broker.js"
import {
  ChargeState,
  type SharedGuestFence,
  type SharedGuestSnapshot,
  type SharedGuestSource,
} from "../memory/shared-guest.js"
import { TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { ThreadedProgram } from "./fixtures/threaded-program.js"
import { guestModule } from "./threads-guest-module.js"

const threaded = guestModule({
  imports: [{ module: "wasi", name: "thread-spawn", params: [0x7f] }],
})

// Keep the real ledger, tickets, and Worker. Hold only the last fence input until disposal joins it.
function holdFence(
  source: SharedGuestSource,
  release: Promise<void>,
  onRetire: () => void,
): SharedGuestSource {
  return {
    create(plan) {
      const backing = source.create(plan)
      const fence = (input: SharedGuestFence) => {
        if (input.kind !== "images") return backing.fence(input)
        return backing.fence({ ...input, revoked: Promise.all([input.revoked, release]) })
      }
      const retire = () => {
        const outcome = backing.retire()
        onRetire()
        return outcome
      }
      return { ...backing, fence, retire }
    },
  }
}

test(
  "immediate disposal joins a draining threaded command after its result",
  async () => {
    const program = new ThreadedProgram()
    const release = Promise.withResolvers<void>()
    const joining = Promise.withResolvers<boolean>()
    const errors: unknown[] = []
    const retired: SharedGuestSnapshot[] = []
    const capture = () => retired.push(...program.backings())
    const clock: BrokerPumpClock = {
      set(run, ms) {
        joining.resolve(true)
        return setTimeout(run, ms)
      },
      clear: clearTimeout,
    }
    try {
      const runtime = await program.install(threaded, {
        processHost(options) {
          const { reservations } = options
          const sharedGuests = holdFence(reservations.sharedGuests, release.promise, capture)
          return createBrokerWith(
            {
              ...options,
              reservations: { ...reservations, sharedGuests },
              onError: (error) => errors.push(error),
            },
            { retirementClock: clock },
          )
        },
      })
      const result = await runtime.run("/bin/threaded", [])
      expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
      const disposal = runtime.dispose()
      const joined = await Promise.race([joining.promise, disposal.then(() => false)])
      const before = program.backings()
      release.resolve()
      await disposal
      expect(before).toMatchObject([{ phase: ChargeState.Draining, fence: "pending" }])
      expect(joined).toBe(true)
      expect(errors).toEqual([])
      expect(retired).toMatchObject([
        {
          phase: ChargeState.AwaitingCollection,
          fence: "passed",
          aliases: { reserved: 0, transferred: 0, retained: 0 },
        },
      ])
    } finally {
      release.resolve()
      await program.dispose()
    }
  },
  TEST_CAP_MS,
)
