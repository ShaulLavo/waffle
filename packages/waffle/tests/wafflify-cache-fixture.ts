import type { AdmittedModuleStore } from "../interrupt/admitted-store.js"
import { InterruptModuleCache } from "../interrupt/loader.js"
import { defaultSharedMemoryPlatform } from "../memory/platform.js"
import { SharedMemoryLedger, type RuntimeReservations } from "../memory/reservations.js"

/** Count actual calls to the packaged driver, including failed processing. */
export class WafflifyCacheFixture {
  readonly reservations = new SharedMemoryLedger(defaultSharedMemoryPlatform).openRuntime(
    defaultSharedMemoryPlatform,
  )
  calls = 0
  constructor(readonly store: AdmittedModuleStore) {}

  cache() {
    const admit: RuntimeReservations["admit"] = (plan) => {
      this.calls++
      return this.reservations.admit(plan)
    }
    return new InterruptModuleCache(4, this.store, {}, { wafflify: { reservations: { admit } } })
  }
}
