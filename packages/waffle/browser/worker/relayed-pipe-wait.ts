import { WAIT32_BYTES } from "../../core/control/park-lane.ts"
import type { RelayedPipeWait } from "../../core/relay/pipe.js"
import { Int32ArrayConstructor } from "../../proc/intrinsics.ts"

/**
 * How a relayed pipe end waits: on the process directory's wake word, or on a word of its own in a
 * process without a runtime, rechecking for a pipe from elsewhere that notifies another word. That
 * word is allocated, and charged, only when an adopted end first waits on it, so a refused charge
 * surfaces at that first wait, inside the blocking call, rather than at bootstrap.
 */
export function relayedPipeWait(
  runtimeState: { readonly wake: Int32Array } | null,
  allocateShared: (length: number) => SharedArrayBuffer,
  checkActive: () => void,
  interrupted: (() => boolean) | undefined,
): RelayedPipeWait {
  let own: Int32Array | undefined
  return {
    get wake() {
      if (runtimeState) return runtimeState.wake
      own ??= new Int32ArrayConstructor(allocateShared(WAIT32_BYTES))
      return own
    },
    checkActive,
    interrupted: interrupted ?? (() => false),
  }
}
