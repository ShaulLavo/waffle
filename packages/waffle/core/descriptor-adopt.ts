import { ENOTSUP } from "./control/errno.js";
import type { AdoptedSlot, EndpointRelay } from "./filesystem.js";
import { SlotKind } from "./slot-kind.js";
import type { Stream } from "./descriptors.js";

/**
 * Builds the stream for an adopted slot of one kind, or `undefined` when it cannot here. `relay`
 * serves the slot's transfers when its endpoint lives in another realm and the kernel relays it.
 */
export type SlotMaterializer = (
  slot: AdoptedSlot,
  relay: EndpointRelay | undefined,
) => Stream | undefined;

const UNMAPPABLE_STREAM_KIND = {
  [SlotKind.PIPE]: "pipe",
  [SlotKind.TTY]: "terminal",
  [SlotKind.SOCKET]: "socket",
  [SlotKind.DEVICE]: "device",
} as const satisfies Partial<Record<number, Stream["kind"]>>;

function unmappableKind(slotKind: number): Stream["kind"] {
  return UNMAPPABLE_STREAM_KIND[slotKind as keyof typeof UNMAPPABLE_STREAM_KIND] ?? "device";
}

/**
 * The stream of an endpoint slot this realm cannot map: a pipe ring or terminal another Worker
 * holds, or a host stream another realm serves. The descriptor stays valid (fdstat, dup and close
 * work against its kernel slot), and every transfer fails `ENOTSUP`: the endpoint exists and is not
 * broken, but this realm has no path to it. `EBADF` would deny a descriptor the kernel holds,
 * `EAGAIN` would invite a retry that can never succeed, and `EIO` would report a device fault.
 */
export function unmappableEndpoint(slotKind: number): Stream {
  const refuse = () => -ENOTSUP;
  return {
    kind: unmappableKind(slotKind),
    read: refuse,
    write: refuse,
    tryRead: refuse,
    tryWrite: refuse,
    readiness: () => ({ readable: false, writable: false, hangup: false, error: ENOTSUP }),
  };
}
