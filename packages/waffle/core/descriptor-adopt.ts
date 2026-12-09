import { MapConstructor, mapDelete, mapGet, mapSet } from "../proc/intrinsics/core.ts";
import { ENOTSUP } from "./control/errno.js";
import type { AdoptedSlot } from "./filesystem.js";
import { SlotKind } from "./slot-kind.js";
import type { OpenDescription, Stream } from "./descriptors.js";

/**
 * Open descriptions of the endpoint streams (pipe ends, terminals, devices, host streams) that
 * descriptor tables in this realm bound, by kernel description id. A table that misses a
 * descriptor another lane of its process created adopts the stream from here. The registry holds
 * no reference: a description leaves it when its last binding drops it.
 */
export class EndpointRegistry {
  readonly #byDescription = new MapConstructor<number, OpenDescription>();

  register(descId: number, description: OpenDescription): void {
    mapSet(this.#byDescription, descId, description);
  }

  /** The live description of kernel description `descId`, if this realm holds one. */
  lookup(descId: number): OpenDescription | undefined {
    const description = mapGet(this.#byDescription, descId);
    return description !== undefined && description.references > 0 ? description : undefined;
  }

  /** Forget `description` once nothing holds it. */
  forget(descId: number, description: OpenDescription): void {
    if (description.references > 0) return;
    if (mapGet(this.#byDescription, descId) === description) mapDelete(this.#byDescription, descId);
  }
}

/** Builds the stream for an adopted slot of one kind, or `undefined` when it cannot here. */
export type SlotMaterializer = (slot: AdoptedSlot) => Stream | undefined;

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
