import type { RelayedPipeWait } from "../../core/relay/pipe.js";
import { Int32ArrayConstructor } from "../../proc/intrinsics.ts";

/**
 * How a relayed pipe end waits: on the process directory's wake word, or on a word of its own in a
 * process without a runtime, rechecking for a pipe from elsewhere that notifies another word. That
 * word is allocated, and charged, only when an adopted end first waits on it.
 */
export function relayedPipeWait(
  runtimeState: { readonly wake: Int32Array } | null,
  allocateShared: (length: number) => SharedArrayBuffer,
  checkActive: () => void,
  interrupted: (() => boolean) | undefined,
): RelayedPipeWait {
  let own: Int32Array | undefined;
  return {
    get wake() {
      if (runtimeState) return runtimeState.wake;
      own ??= new Int32ArrayConstructor(allocateShared(4));
      return own;
    },
    checkActive,
    interrupted: interrupted ?? (() => false),
  };
}
