import type { LifetimeArm } from "../../core/lifetime.js"

/** Before assignment only the Worker's own lifetime lock names may cross the boundary. */
export const THREAD_PRELOAD = "preload-thread"
export interface ThreadPreload {
  readonly type: typeof THREAD_PRELOAD
  readonly lifetime?: LifetimeArm
}
