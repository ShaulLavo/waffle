import { ENOTSUP } from "./control/errno.js"
import { ProcessErrno, ProcessError } from "./control/errors.js"
import { reflectApply } from "../proc/intrinsics/core.ts"
import type { AdoptedSlot } from "./filesystem.js"
import { SlotKind } from "./slot-kind.js"
import type { Stream } from "./descriptors.js"

/** Builds the stream for an adopted slot of one kind, or `undefined` when it cannot here. */
export type SlotMaterializer = (slot: AdoptedSlot) => Stream | undefined

const UNMAPPABLE_STREAM_KIND = {
  [SlotKind.PIPE]: "pipe",
  [SlotKind.TTY]: "terminal",
  [SlotKind.SOCKET]: "socket",
  [SlotKind.DEVICE]: "device",
} as const satisfies Partial<Record<number, Stream["kind"]>>

const WeakMapConstructor = WeakMap
const weakMapHas = WeakMap.prototype.has
const weakMapSet = WeakMap.prototype.set
const unmappableStreams = new WeakMapConstructor<object, true>()
const slotRelayedStreams = new WeakMapConstructor<object, true>()

function unmappableKind(slotKind: number): Stream["kind"] {
  return UNMAPPABLE_STREAM_KIND[slotKind as keyof typeof UNMAPPABLE_STREAM_KIND] ?? "device"
}

/**
 * The stream of an endpoint slot this realm cannot map: a pipe ring or terminal another Worker
 * holds, or a host stream another realm serves. The descriptor stays valid (fdstat, dup and close
 * work against its kernel slot), and every transfer fails `ENOTSUP`: the endpoint exists and is not
 * broken, but this realm has no path to it. `EBADF` would deny a descriptor the kernel holds,
 * `EAGAIN` would invite a retry that can never succeed, and `EIO` would report a device fault.
 */
export function unmappableEndpoint(slotKind: number): Stream {
  const refuse = () => -ENOTSUP
  const stream: Stream = {
    kind: unmappableKind(slotKind),
    read: refuse,
    write: refuse,
    tryRead: refuse,
    tryWrite: refuse,
    readiness: () => ({ readable: false, writable: false, hangup: false, error: ENOTSUP }),
  }
  return markUnmappableEndpoint(stream)
}

/**
 * Record `stream` as an endpoint this realm cannot map, though it may reach it some other way (the
 * kernel's relay), and that no spawn or exec can carry: one would fail `ENOTSUP`.
 */
export function markUnmappableEndpoint<T extends Stream>(stream: T): T {
  reflectApply(weakMapSet, unmappableStreams, [stream, true])
  return stream
}

/**
 * Whether `resource` is an endpoint this realm cannot map and no spawn or exec can carry: a
 * relayed terminal, a synthetic file another lane opened, an opaque host stream, or an adopted slot no
 * materializer serves here.
 */
function isUnmappableEndpoint(resource: object): boolean {
  return reflectApply(weakMapHas, unmappableStreams, [resource]) as boolean
}

/** Refuse to carry `resource` into a spawn or exec when no spawn or exec can carry it. */
export function refuseUnmappableEndpoint(resource: object): void {
  if (!isUnmappableEndpoint(resource)) return
  throw new ProcessError(
    ProcessErrno.NOTSUP,
    "endpoint inheritance from another lane is unsupported",
  )
}

/**
 * Record `stream` as a kernel-backed endpoint this realm reaches only through the kernel's relay,
 * by its slot: a spawn or exec carries it as its kernel slot. The child's or successor's table
 * takes a ring reference of its own to a pipe end, and shares a FIFO end's open file description,
 * which holds the end's reservation.
 */
export function markSlotRelayedEndpoint<T extends Stream>(stream: T): T {
  reflectApply(weakMapSet, slotRelayedStreams, [stream, true])
  return stream
}

/** Whether `resource` is a kernel-backed endpoint a spawn or exec carries by its slot. */
export function isSlotRelayedEndpoint(resource: object): boolean {
  return reflectApply(weakMapHas, slotRelayedStreams, [resource]) as boolean
}
