import { descriptor, ErrorConstructor, objectHasOwn } from "../proc/intrinsics/core.ts"
import { SlotKind } from "./slot-kind.js"
import {
  FilesystemError,
  type FileHandle,
  type KernelEndpoint,
  type SlotCacheSnapshot,
  type SlotGrantView,
} from "./filesystem.js"
import { EMFILE, ENFILE } from "./control/errno.js"
import { NodeKinds } from "./node-kinds.js"
import type { Descriptor, OpenDescription, Resource, Stream } from "./descriptors.js"

/** A table entry. Internal slot-cache metadata and close-on-exec are own data properties on every
 * binding, and only the table reads or writes them, so no inherited accessor ever receives a
 * binding as its receiver. A kernel-backed binding's rights, preopen name and close-on-exec are a
 * cache of its slot's kernel grant, exact for slot generation `slotGen` only. */
export interface Binding extends Descriptor {
  resource: Resource
  cloexec: boolean
  tableId: number
  kernelFd: number | undefined
  ownsHandle: boolean
  handleReleased: boolean
  slotGen: number | undefined
  slotDescId: number | undefined
  slotIncarnation: number | undefined
  slotKind: number | undefined
  endpointId: number | undefined
  slotAccess: number | undefined
  /** The handle of a stream's endpoint slot; files, directories and kernel sockets use their own. */
  slotHandle: FileHandle | undefined
  /** The stream `slotHandle` was bound for; a copy that swaps its stream loses the slot. */
  slotStream: Resource | undefined
}
/** `slotGen` value that forces the next use to refetch the slot's grant. */
export const GRANT_STALE = -1
/** An own data property's value; never runs an inherited or own accessor. An accessor
 * descriptor has no own `value`, so it reads as absent rather than from the prototype chain. */
export function ownValue(object: object, key: string): unknown {
  const property = descriptor(object, key)
  if (property === undefined || !objectHasOwn(property, "value")) return undefined
  return property.value
}

export function resourceHandle(resource: Resource): FileHandle | undefined {
  if (resource.kind === NodeKinds.FILE || resource.kind === NodeKinds.DIRECTORY)
    return resource.handle
  return resource.kernelHandle
}
/** The kernel handle behind `entry`: its resource's own, or its stream's endpoint slot. */
export function descriptorHandle(entry: Descriptor): FileHandle | undefined {
  const own = resourceHandle(entry.resource)
  if (own !== undefined) return own
  const slot = ownValue(entry, "slotHandle")
  if (typeof slot !== "number") return undefined
  // A spread copy that swapped in another stream would otherwise carry this stream's slot.
  return ownValue(entry, "slotStream") === entry.resource ? slot : undefined
}
export function bindingHandle(entry: Binding): FileHandle | undefined {
  return resourceHandle(entry.resource) ?? entry.slotHandle
}
export function isStream(resource: Resource): resource is Stream {
  return resource.kind !== NodeKinds.FILE && resource.kind !== NodeKinds.DIRECTORY
}
export function resourceNodeKind(resource: Resource): "file" | "directory" | "socket" {
  if (resource.kind === NodeKinds.DIRECTORY) return "directory"
  if (resource.kind === NodeKinds.SOCKET) return "socket"
  return "file"
}
export function resourceWithHandle(resource: Resource, handle: FileHandle): Resource {
  if (resource.kind === NodeKinds.FILE) {
    return { kind: NodeKinds.FILE, handle, append: resource.append, fdflags: resource.fdflags }
  }
  if (resource.kind === NodeKinds.DIRECTORY) return { kind: NodeKinds.DIRECTORY, handle }
  if (resource.withHandle) return resource.withHandle(handle)
  return resource
}
export interface ForkTableSnapshot {
  readonly entries: Map<number, Binding>
  readonly boundHandles: Map<FileHandle, number>
  readonly boundDescriptions: Map<OpenDescription, number>
  readonly next: number
}

/** Whether the child adopted the same slot with no access beyond the parent's grant. */
export function matchesForkParentGrant(
  parentEntry: Binding,
  childSnap: SlotCacheSnapshot | undefined,
): boolean {
  if (!childSnap) return false
  if (
    parentEntry.slotIncarnation !== undefined &&
    parentEntry.slotIncarnation !== 0 &&
    childSnap.slotIncarnation !== parentEntry.slotIncarnation
  ) {
    return false
  }
  if (parentEntry.slotDescId !== undefined && childSnap.descId !== parentEntry.slotDescId) {
    return false
  }
  if (
    parentEntry.slotKind !== undefined &&
    childSnap.slotKind !== undefined &&
    childSnap.slotKind !== parentEntry.slotKind
  ) {
    return false
  }
  if (
    parentEntry.endpointId !== undefined &&
    childSnap.endpointId !== undefined &&
    childSnap.endpointId !== parentEntry.endpointId
  ) {
    return false
  }
  if (
    parentEntry.slotAccess !== undefined &&
    (childSnap.access & parentEntry.slotAccess) !== childSnap.access
  ) {
    return false
  }
  return true
}

/** Whether `resource` is a pipe end the kernel installs in `INSTALL_PIPE`'s `secondary` role. */
export function isPipeEnd(resource: Resource, secondary: boolean): boolean {
  if (!isStream(resource)) return false
  const endpoint = resource.kernelEndpoint
  return endpoint?.slotKind === SlotKind.PIPE && endpoint.secondary === secondary
}
/** The kernel endpoints of a pipe's two ends, read end first, when both are pipe-end streams. */
export function pipeKernelEndpoints(
  read: Resource,
  write: Resource,
): readonly [KernelEndpoint, KernelEndpoint] | undefined {
  if (!isStream(read) || !isStream(write)) return undefined
  const readEnd = read.kernelEndpoint
  const writeEnd = write.kernelEndpoint
  return readEnd && writeEnd ? [readEnd, writeEnd] : undefined
}
/**
 * The error a refused kernel bind throws. A full kernel table reads as a full descriptor table,
 * and a kernel out of pipe ids reaches the guest as ENFILE.
 */
export function bindFailure(bound: number): Error {
  if (bound === -EMFILE) return new RangeError("descriptor table is full")
  if (bound === -ENFILE) return new FilesystemError(ENFILE, "kernel open file limit reached")
  return new ErrorConstructor(`kernel descriptor bind failed (${bound})`)
}

/**
 * Whether the grant the creating operation reported needs no narrowing call: it grants nothing the
 * binding asked to drop (narrowing would leave it as it is) and names the binding's preopen. A
 * stale report is safe: its generation no longer matches the slot.
 */
export function grantWithinBinding(binding: Binding, grant: SlotGrantView): boolean {
  return (
    (grant.rightsBase & ~binding.rightsBase) === 0n &&
    (grant.rightsInheriting & ~binding.rightsInheriting) === 0n &&
    (binding.preopen === undefined || grant.preopen === binding.preopen)
  )
}
