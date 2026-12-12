import {
  DescriptorTable,
  MAX_DESCRIPTOR,
  OpenDescription,
  descriptorKernelFd,
  descriptorSlotIncarnation,
  type Descriptor,
  type Resource,
  type Stream,
} from "../core/descriptors.js"
import { requireBootstrapClaim } from "../core/control/bootstrap-claim.ts"
import { ENOTSUP } from "../core/control/errno.js"
import { isSlotRelayedEndpoint } from "../core/descriptor-adopt.js"
import { FDFLAG_APPEND, FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import { FIRST_PREOPEN_FD } from "../core/fd-numbering.js"
import { shareDirectoryOfd } from "../core/open-file.js"
import { VfsRuntimeClient, type VfsIdentity } from "../vfs/runtime-bridge.js"
import { directoryState } from "./directory.js"
import {
  arrayAppend,
  isInstance,
  isSharedArrayBuffer,
  objectHasOwn,
  MapConstructor,
  mapForEach,
  mapGet,
  mapSet,
  SetConstructor,
  setAdd,
  setHas,
} from "./intrinsics.ts"
import { ProcessErrno, ProcessError } from "./types.js"
import { ResourceKind } from "./owner/resource-kind.js"
import type { WorkerDescriptorCodec, WorkerProcessTransport } from "./worker-client.js"
import { NodeKinds } from "../core/node-kinds.js"
import { resolveSocketDatagram } from "../core/filesystem.js"
import { FT_SOCKET, FT_SOCKET_DGRAM } from "../core/wasi/constants.js"

/**
 * A source's own kernel fd. Spawn's owner and exec's page clone it into the child's table and
 * rewrite `kernelFd` to the clone before the child sees it; nothing travels as a token.
 */
export interface FilesystemKernelFdToken {
  readonly kind: "filesystem"
  readonly resource: "file" | "directory"
  readonly kernelFd: number
  readonly slotIncarnation?: number
  readonly fdflags?: number
  readonly ofd?: SharedArrayBuffer
}

function isOptionalSlotIncarnation(token: object): boolean {
  if (!("slotIncarnation" in token) || token.slotIncarnation === undefined) return true
  return (
    typeof token.slotIncarnation === "number" &&
    Number.isInteger(token.slotIncarnation) &&
    token.slotIncarnation >= 0 &&
    token.slotIncarnation <= 0xffff_ffff
  )
}

export function isFilesystemKernelFdToken(token: unknown): token is FilesystemKernelFdToken {
  if (typeof token !== "object" || token === null) return false
  if (!("kind" in token) || token.kind !== "filesystem") return false
  if (!("resource" in token)) return false
  if (token.resource !== NodeKinds.FILE && token.resource !== NodeKinds.DIRECTORY) return false
  if (!("kernelFd" in token) || !Number.isSafeInteger(token.kernelFd)) return false
  return (token.kernelFd as number) >= 0 && isOptionalSlotIncarnation(token)
}

export interface SocketKernelFdToken {
  readonly kind: "socket"
  readonly kernelFd: number
  readonly slotIncarnation?: number
}

/**
 * A kernel-backed endpoint's own kernel fd, such as a pipe end another lane holds the ring of.
 * Spawn's owner and exec's page clone the slot into the child's table, whose kernel takes the
 * child's own reference to the endpoint, and rewrite `kernelFd` to the clone.
 */
export interface EndpointKernelFdToken {
  readonly kind: typeof ResourceKind.ENDPOINT
  readonly kernelFd: number
  readonly slotIncarnation?: number
}

/** A token of `kind` that names one kernel slot: a non-negative fd and an optional incarnation. */
function isKernelSlotToken(token: unknown, kind: string): boolean {
  return (
    typeof token === "object" &&
    token !== null &&
    "kind" in token &&
    token.kind === kind &&
    "kernelFd" in token &&
    Number.isSafeInteger(token.kernelFd) &&
    (token.kernelFd as number) >= 0 &&
    isOptionalSlotIncarnation(token)
  )
}

export function isSocketKernelFdToken(token: unknown): token is SocketKernelFdToken {
  return isKernelSlotToken(token, NodeKinds.SOCKET)
}

export function isEndpointKernelFdToken(token: unknown): token is EndpointKernelFdToken {
  return isKernelSlotToken(token, ResourceKind.ENDPOINT)
}

export interface FilesystemDescriptorCodecOptions {
  readonly importSocket?: (kernelFd: number, handle: number) => Stream
  /**
   * The description of the endpoint slot a spawn or exec staged at `kernelFd` in this process's
   * table, adopted and served through the lane's relay (`DescriptorTable.adoptEndpoint`). Without
   * it a guest lane's codec refuses endpoint tokens.
   */
  readonly importEndpoint?: (kernelFd: number) => OpenDescription
}

/**
 * A socket a realm holds without a socket lane, as page-side hosts do. A guest import resolves the
 * socket's type once, when it adopts the descriptor, so `filetype()` stays a constant.
 */
function passiveKernelSocketStream(handle: number, datagram?: boolean): Stream {
  const stream: Stream = {
    kind: NodeKinds.SOCKET,
    kernelHandle: handle,
    read: () => -58,
    write: () => -58,
    readiness: () => ({ readable: false, writable: false, hangup: false }),
    withHandle: (nextHandle) => passiveKernelSocketStream(nextHandle, datagram),
  }
  if (datagram === undefined) return stream
  const filetype = datagram ? FT_SOCKET_DGRAM : FT_SOCKET
  return { ...stream, filetype: () => filetype }
}

/**
 * Cross-process descriptor codec. A guest describes its own kernel fds; the process owner
 * (spawn) or the page (exec) clones them into the child's table before the child imports them.
 * Guest workers pass their `VfsRuntimeClient`; page-side hosts pass the child's `VfsIdentity`
 * and keep the cloned kernel fd as the resource handle.
 */
export function createFilesystemDescriptorCodec(
  filesystem: VfsRuntimeClient | VfsIdentity | undefined,
  options?: FilesystemDescriptorCodecOptions,
): WorkerDescriptorCodec {
  const client = isInstance(filesystem, VfsRuntimeClient) ? filesystem : undefined
  const identity = client?.connection ?? (filesystem as VfsIdentity | undefined)
  return {
    export(
      descriptor: Descriptor,
    ): FilesystemKernelFdToken | SocketKernelFdToken | EndpointKernelFdToken {
      const resource = descriptor.resource
      if (isSlotRelayedEndpoint(resource)) return exportEndpoint(descriptor, client)
      if (resource.kind === NodeKinds.SOCKET && resource.kernelHandle !== undefined) {
        if (!client) throw new TypeError("socket export requires a client")
        const kernelFd = descriptorKernelFd(descriptor) ?? client.kernelFd(resource.kernelHandle)
        const slotIncarnation = descriptorSlotIncarnation(descriptor)
        return {
          kind: NodeKinds.SOCKET,
          kernelFd,
          ...(slotIncarnation !== undefined && slotIncarnation > 0 ? { slotIncarnation } : {}),
        }
      }
      if (resource.kind !== NodeKinds.FILE && resource.kind !== NodeKinds.DIRECTORY) {
        throw new TypeError("not a filesystem descriptor")
      }
      if (!client) throw new TypeError("filesystem export requires a client")
      let fdflags: number | undefined
      if (resource.kind === NodeKinds.FILE) {
        const live = client.getFileFlags(resource.handle)
        const base = resource.fdflags ?? 0
        fdflags =
          live !== undefined
            ? (base & ~(FDFLAG_APPEND | FDFLAG_NONBLOCK)) | live
            : (base & ~FDFLAG_APPEND) | (resource.append ? FDFLAG_APPEND : 0)
      }
      const dirOfd =
        resource.kind === NodeKinds.DIRECTORY
          ? shareDirectoryOfd(resource, client.connection)
          : undefined
      const kernelFd = descriptorKernelFd(descriptor) ?? client.kernelFd(resource.handle)
      const slotIncarnation = descriptorSlotIncarnation(descriptor)
      return {
        kind: "filesystem",
        resource: resource.kind,
        kernelFd,
        ...(slotIncarnation !== undefined && slotIncarnation > 0 ? { slotIncarnation } : {}),
        ...(fdflags !== undefined ? { fdflags } : {}),
        ...(dirOfd ? { ofd: dirOfd } : {}),
      }
    },
    import(token: unknown): OpenDescription {
      if (!client) requireBootstrapClaim(identity)
      if (isEndpointKernelFdToken(token)) return importEndpoint(token, client, options)
      if (isSocketKernelFdToken(token)) {
        if (!identity) throw new TypeError("socket import requires a process identity")
        if (!client) {
          const stream =
            options?.importSocket?.(token.kernelFd, token.kernelFd) ??
            passiveKernelSocketStream(token.kernelFd)
          return new OpenDescription(stream)
        }
        const handle = client.adoptKernelFd(token.kernelFd, "socket")
        const stream =
          options?.importSocket?.(token.kernelFd, handle) ??
          passiveKernelSocketStream(handle, resolveSocketDatagram(client.descriptorControl, handle))
        return new OpenDescription(stream, () => {
          client.release(handle)
        })
      }
      if (!isFilesystemKernelFdToken(token)) {
        throw new TypeError("not a filesystem descriptor token")
      }
      if (!identity) throw new TypeError("filesystem import requires a process identity")
      // The page keeps the cloned fd itself; a guest adopts it into its client.
      if (!client) return new OpenDescription(importedResource(token, identity, token.kernelFd))
      const handle = client.adoptKernelFd(token.kernelFd, token.resource)
      return new OpenDescription(importedResource(token, identity, handle), () => {
        client.release(handle)
      })
    },
    // The clone, and an endpoint's reference, are reaped with the child's kernel record.
    discard(token: unknown) {
      if (
        !isFilesystemKernelFdToken(token) &&
        !isSocketKernelFdToken(token) &&
        !isEndpointKernelFdToken(token)
      )
        throw new TypeError("not a filesystem descriptor token")
    },
  }
}

/**
 * The page's copy of a spawned child's table records an endpoint slot without serving it: the
 * kernel record holds the endpoint's reference, and the child's own lane adopts the slot through
 * its relay when it installs the same bindings.
 */
function importEndpoint(
  token: EndpointKernelFdToken,
  client: VfsRuntimeClient | undefined,
  options: FilesystemDescriptorCodecOptions | undefined,
): OpenDescription {
  if (!client) return new OpenDescription(passiveKernelEndpointStream())
  if (!options?.importEndpoint) {
    throw new ProcessError(ProcessErrno.NOTSUP, "endpoint import requires a relaying lane")
  }
  return options.importEndpoint(token.kernelFd)
}

/** A pipe end the page records for a child whose lane serves it; the page never does I/O on it. */
function passiveKernelEndpointStream(): Stream {
  return {
    kind: NodeKinds.PIPE,
    read: () => -ENOTSUP,
    write: () => -ENOTSUP,
    readiness: () => ({ readable: false, writable: false, hangup: false }),
  }
}

/** An endpoint relayed by slot travels as that slot: its kernel fd and incarnation. */
function exportEndpoint(
  descriptor: Descriptor,
  client: VfsRuntimeClient | undefined,
): EndpointKernelFdToken {
  const kernelFd = descriptorKernelFd(descriptor)
  if (!client || kernelFd === undefined) {
    throw new ProcessError(ProcessErrno.BADF, "endpoint export requires its kernel slot")
  }
  const slotIncarnation = descriptorSlotIncarnation(descriptor)
  return {
    kind: ResourceKind.ENDPOINT,
    kernelFd,
    ...(slotIncarnation !== undefined && slotIncarnation > 0 ? { slotIncarnation } : {}),
  }
}

/** Rebuild an imported descriptor's resource around `handle`, sharing its kernel OFD state. */
function importedResource(
  token: FilesystemKernelFdToken,
  identity: VfsIdentity,
  handle: number,
): Resource {
  if (token.resource === NodeKinds.FILE) {
    const fdflags = token.fdflags ?? 0
    return { kind: NodeKinds.FILE, handle, append: (fdflags & 1) !== 0, fdflags }
  }
  if (token.resource !== NodeKinds.DIRECTORY)
    throw new TypeError("filesystem resource kind is unknown")
  const resource: Resource = { kind: NodeKinds.DIRECTORY, handle }
  if (isSharedArrayBuffer(token.ofd)) shareDirectoryOfd(resource, identity, token.ofd)
  return resource
}

/** Validate every child binding before importing or replacing a descriptor. */
export function validateWorkerBindings(transport: WorkerProcessTransport, highest: number): void {
  requireBootstrapClaim(transport)
  const targets = new SetConstructor<number>()
  for (let index = 0; index < transport.bindings.length; index++) {
    const binding = transport.bindings[index]!
    if (
      !Number.isInteger(binding.fd) ||
      binding.fd < 0 ||
      binding.fd > MAX_DESCRIPTOR ||
      setHas(targets, binding.fd)
    ) {
      throw new ProcessError(ProcessErrno.INVAL, "invalid descriptor binding")
    }
    if (binding.fd > highest)
      throw new ProcessError(
        ProcessErrno.BADF,
        `descriptor binding ${binding.fd} is above the per-process limit`,
      )
    setAdd(targets, binding.fd)
    if (objectHasOwn(binding, "cloexec") && typeof binding.cloexec !== "boolean")
      throw new ProcessError(ProcessErrno.INVAL, "invalid transferred close-on-exec flag")
    if (binding.preopen !== undefined && typeof binding.preopen !== "string")
      throw new ProcessError(ProcessErrno.INVAL, "invalid transferred preopen name")
    if (
      !Number.isInteger(binding.reference) ||
      binding.reference < 0 ||
      binding.reference >= transport.resources.length
    ) {
      throw new TypeError("invalid transferred descriptor reference")
    }
  }
}

/** Group duplicate bindings by open description, retaining exactly one transferred lifetime. */
export function installWorkerBindings(
  transport: WorkerProcessTransport,
  descriptors: DescriptorTable,
  codec: WorkerDescriptorCodec,
): void {
  validateWorkerBindings(transport, descriptors.highestDescriptor)
  const imported = new MapConstructor<
    number,
    { description: OpenDescription; resource: Resource }
  >()
  const staged = new DescriptorTable()
  const previous = new MapConstructor<number, Descriptor | undefined>()
  const held: (() => void)[] = []
  const installed: number[] = []
  let failed = false
  let failure: unknown
  const cleanupErrors: unknown[] = []
  const cleanup = (action: () => void) => {
    try {
      action()
    } catch (error) {
      arrayAppend(cleanupErrors, error)
    }
  }

  // Import every token before changing the descriptor table. A malformed later token must not
  // leave an earlier inherited descriptor live while the worker reports its typed startup error.
  try {
    for (let index = 0; index < transport.bindings.length; index++) {
      const binding = transport.bindings[index]!
      let source = mapGet(imported, binding.reference)
      if (!source) {
        const description = codec.import(
          transport.resources[binding.reference],
          directoryState(transport).pid,
        )
        staged.add(description, {
          rightsBase: binding.rightsBase,
          rightsInheriting: binding.rightsInheriting,
        })
        source = { description, resource: description.resource }
        mapSet(imported, binding.reference, source)
      }
      // Checked before any descriptor changes: a kernel placement replaces the slot it lands on.
      if (binding.preopen !== undefined && source.resource.kind !== NodeKinds.DIRECTORY)
        throw new ProcessError(ProcessErrno.INVAL, "preopen binding requires a directory")
    }

    vacateTargetedSources(transport, imported, descriptors)
    // Hold replaced bindings (descriptions and kernel handles) until the transaction commits.
    // This keeps rollback safe even when an inherited fd replaces an owned duplicate or preopen.
    for (let index = 0; index < transport.bindings.length; index++) {
      const binding = transport.bindings[index]!
      // A peek, not a lookup: the kernel slot a spawn staged at `binding.fd` is the one installed.
      const entry = descriptors.peek(binding.fd)
      mapSet(previous, binding.fd, entry)
      if (entry) arrayAppend(held, descriptors.holdBinding(entry))
    }
    for (let index = 0; index < transport.bindings.length; index++) {
      const binding = transport.bindings[index]!
      const source = mapGet(imported, binding.reference)!
      const target: Descriptor = {
        ...source,
        rightsBase: binding.rightsBase,
        rightsInheriting: binding.rightsInheriting,
      }
      const cloexec = objectHasOwn(binding, "cloexec") && binding.cloexec === true
      if (binding.preopen === undefined && !cloexec) descriptors.inherit(binding.fd, target)
      else {
        const restored = { ...target, preopen: binding.preopen, cloexec }
        descriptors.restore(binding.fd, restored)
      }
      arrayAppend(installed, binding.fd)
    }
  } catch (error) {
    failed = true
    failure = error
    rollbackInstalledBindings(descriptors, installed, previous, cleanup)
  }

  cleanup(() => staged.dispose())
  for (let index = 0; index < held.length; index++) cleanup(() => held[index]!())
  // Preserve the exact import error for startup classification, including non-Error throws.
  // Teardown must still refuse a safe completion when any abandoned resource failed release.
  for (let index = 0; index < cleanupErrors.length; index++)
    descriptors.recordCleanupFailure(cleanupErrors[index]!)
  if (failed) throw failure
  if (cleanupErrors.length)
    throw new AggregateError(cleanupErrors, "inherited descriptor cleanup failed")
  settlePlacedPreopens(descriptors, installed)
}

/**
 * A staged spawn clones each kernel slot at the parent's number, and the bindings above move it to
 * its own number, freeing the parent's. libc discovers preopens upward from fd 3 and stops at the
 * first number that is not open, so each preopen the runtime placed, never one a binding installed,
 * moves down into the lowest free number below it. The number was just read free, so a refused
 * move is a broken invariant, never a guest error.
 */
function settlePlacedPreopens(descriptors: DescriptorTable, installed: readonly number[]): void {
  const bound = new SetConstructor<number>(installed)
  const placed: number[] = []
  descriptors.visitEntries((entry, fd) => {
    if (entry.preopen !== undefined && !setHas(bound, fd)) arrayAppend(placed, fd)
  })
  placed.sort((a, b) => a - b)
  let free = FIRST_PREOPEN_FD
  for (let index = 0; index < placed.length; index++) {
    const fd = placed[index]!
    while (free < fd && descriptors.occupied(free)) free++
    if (free < fd && !descriptors.moveTo(fd, free))
      throw new Error(`preopen ${fd} could not move to free descriptor ${free}`)
    free++
  }
}

function rollbackInstalledBindings(
  descriptors: DescriptorTable,
  installed: readonly number[],
  previous: ReadonlyMap<number, Descriptor | undefined>,
  cleanup: (step: () => void) => void,
): void {
  for (let index = installed.length - 1; index >= 0; index--) {
    const fd = installed[index]!
    const entry = mapGet(previous, fd)
    cleanup(entry ? () => descriptors.restore(fd, entry) : () => void descriptors.close(fd))
  }
}

/**
 * Park every imported source whose kernel slot sits on a number another binding takes, before
 * any placement: a staged slot then never stands where an earlier binding lands.
 */
function vacateTargetedSources(
  transport: WorkerProcessTransport,
  imported: ReadonlyMap<number, { description: OpenDescription; resource: Resource }>,
  descriptors: DescriptorTable,
): void {
  const taken = new SetConstructor<number>()
  const own = new MapConstructor<number, Set<number>>()
  for (let index = 0; index < transport.bindings.length; index++) {
    const binding = transport.bindings[index]!
    setAdd(taken, binding.fd)
    let fds = mapGet(own, binding.reference)
    if (!fds) mapSet(own, binding.reference, (fds = new SetConstructor<number>()))
    setAdd(fds, binding.fd)
  }
  mapForEach(imported, (source, reference) => {
    const ownFds = mapGet(own, reference)!
    descriptors.vacateSlot(
      { ...source, rightsBase: 0n, rightsInheriting: 0n },
      (kernelFd) => setHas(taken, kernelFd) && !setHas(ownFds, kernelFd),
    )
  })
}
