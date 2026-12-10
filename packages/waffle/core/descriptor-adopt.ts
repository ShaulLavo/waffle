import { ENOTSUP } from "./control/errno.js";
import { reflectApply } from "../proc/intrinsics/core.ts";
import type { AdoptedSlot } from "./filesystem.js";
import { SlotKind } from "./slot-kind.js";
import type { Stream } from "./descriptors.js";

/** Builds the stream for an adopted slot of one kind, or `undefined` when it cannot here. */
export type SlotMaterializer = (slot: AdoptedSlot) => Stream | undefined;

const UNMAPPABLE_STREAM_KIND = {
  [SlotKind.PIPE]: "pipe",
  [SlotKind.TTY]: "terminal",
  [SlotKind.SOCKET]: "socket",
  [SlotKind.DEVICE]: "device",
} as const satisfies Partial<Record<number, Stream["kind"]>>;

const WeakMapConstructor = WeakMap;
const weakMapHas = WeakMap.prototype.has;
const weakMapSet = WeakMap.prototype.set;
const unmappableStreams = new WeakMapConstructor<object, true>();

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
  const stream: Stream = {
    kind: unmappableKind(slotKind),
    read: refuse,
    write: refuse,
    tryRead: refuse,
    tryWrite: refuse,
    readiness: () => ({ readable: false, writable: false, hangup: false, error: ENOTSUP }),
  };
  return markUnmappableEndpoint(stream);
}

/**
 * Record `stream` as an endpoint this realm cannot map, though it may reach it some other way (the
 * kernel's relay): an exec or spawn that would carry it fails `ENOTSUP`.
 */
export function markUnmappableEndpoint<T extends Stream>(stream: T): T {
  reflectApply(weakMapSet, unmappableStreams, [stream, true]);
  return stream;
}

/**
 * Whether `resource` is an endpoint this realm cannot map. An exec or spawn that would carry one
 * fails `ENOTSUP` until the kernel's endpoint relay exports it by slot.
 */
export function isUnmappableEndpoint(resource: object): boolean {
  return reflectApply(weakMapHas, unmappableStreams, [resource]) as boolean;
}
