import { constants } from "node:fs"
import {
  OpenDescription,
  type Descriptor,
  type DescriptorTable,
  type Resource,
} from "../core/descriptors.js"
import {
  descriptorFlagError,
  FDFLAG_APPEND,
  FDFLAG_DSYNC,
  FDFLAG_RSYNC,
  FDFLAG_SYNC,
  FDFLAGS_MASK,
} from "../core/fd-flags.js"
import { memoryViews } from "../core/memory-views.js"
import { RIGHT_FD_FDSTAT_SET_FLAGS } from "../core/rights.js"
import type { WorkerProcessClient } from "./worker-client.js"
import { OpenAccess } from "../core/open-access.js"
import { NodeKinds } from "../core/node-kinds.js"
import { Filestat } from "../core/wasi/filestat.js"
import {
  EBADF,
  ENOTCAPABLE,
  EVENTRWFLAGS_HANGUP,
  EVENTTYPE_CLOCK,
  EVENTTYPE_FD_READ,
  pollHangup,
} from "../core/wasi/constants.js"
import {
  pollErrorState,
  pollEventFlags,
  pollState,
  pollStateReports,
} from "../core/wasi/poll-state.js"
import { PollEvent as LinuxPollEvent } from "../core/wasi/poll-event.js"
import {
  EventRecord,
  Fdstat,
  Iovec,
  WasiSize,
  SubscriptionRecord,
  SubscriptionClock,
  SubscriptionFdReadwrite,
} from "../core/wasi/layout.js"

const READ = 1n << 1n
const WRITE = 1n << 6n
const POLL = 1n << 27n
const UNSUPPORTED_SYNC_OPEN_FLAGS =
  FDFLAG_RSYNC | (constants.O_DSYNC ? 0 : FDFLAG_DSYNC) | (constants.O_SYNC ? 0 : FDFLAG_SYNC)

export interface NodeWasiImports {
  wasi_snapshot_preview1: Record<string, (...args: number[]) => number>
  [namespace: string]: WebAssembly.ModuleImports
}

export type NodeWasiGuard = (fn: (...args: number[]) => number) => (...args: number[]) => number

type NativeResource = Extract<Resource, { handle: number }> & {
  readonly nodeWasiFd: number
  fdflags: number
}

function isNativeResource(resource: Resource): resource is NativeResource {
  return (
    (resource.kind === NodeKinds.FILE || resource.kind === NodeKinds.DIRECTORY) &&
    "nodeWasiFd" in resource &&
    Number.isInteger(resource.nodeWasiFd) &&
    "fdflags" in resource &&
    typeof resource.fdflags === "number"
  )
}

export function nodeWasiDescriptor(entry: Descriptor | undefined): number | undefined {
  if (!entry || !isNativeResource(entry.resource)) return undefined
  return entry.resource.nodeWasiFd
}

function translateDescriptorArguments(
  args: number[],
  indices: readonly number[],
  descriptors: DescriptorTable,
): number | undefined {
  for (const index of indices) {
    const fd = nodeWasiDescriptor(descriptors.get(args[index]! >>> 0))
    if (fd === undefined) return 8
    args[index] = fd
  }
}

function descriptorArgumentIndices(name: string): readonly number[] {
  if (name === "path_link") return [0, 4]
  if (name === "path_rename") return [0, 3]
  if (name === "path_symlink") return [2]
  if (name.startsWith("fd_") || name.startsWith("path_") || name.startsWith("sock_")) return [0]
  return []
}

function isOpenedNativeDirectory(
  views: () => ReturnType<typeof memoryViews>,
  fdstatGet: ((...args: number[]) => number) | undefined,
  fd: number,
  outPtr: number,
  oflags: number,
): boolean {
  if ((oflags & 2) !== 0) return true
  if (!fdstatGet) return false
  const bytes = views().bytes()
  if (bytes.length < Fdstat.Bytes) return false
  const top = (bytes.length - Fdstat.Bytes) & ~7
  const at = outPtr + 4 <= top ? top : 0
  const saved = bytes.slice(at, at + Fdstat.Bytes)
  try {
    return fdstatGet(fd, at) === 0 && views().view().getUint8(at) === 3
  } finally {
    views().bytes().set(saved, at)
  }
}

/** One guest namespace owns both process capabilities and private Node WASI handles. Native
 * numbers never escape path_open or enter fd_renumber: even a reused native handle cannot alias
 * a pipe, and closing/replacing a guest binding releases only its own open description. */
export function installNodeWasiDescriptors(
  imports: NodeWasiImports,
  memory: () => WebAssembly.Memory,
  descriptors: DescriptorTable,
  preopenCount: number,
  client: WorkerProcessClient,
  isSignalPending: () => boolean,
  guard: NodeWasiGuard,
): void {
  const wasi = imports.wasi_snapshot_preview1
  const original = { ...wasi }
  const views = () => memoryViews(memory())
  const native = (fd: number, directory: boolean, fdflags: number): NativeResource =>
    directory
      ? { kind: NodeKinds.DIRECTORY, handle: fd, nodeWasiFd: fd, fdflags }
      : {
          kind: NodeKinds.FILE,
          handle: fd,
          nodeWasiFd: fd,
          append: (fdflags & FDFLAG_APPEND) !== 0,
          fdflags,
        }
  const description = (fd: number, directory: boolean, fdflags = 0) =>
    new OpenDescription(native(fd, directory, fdflags), () => {
      original.fd_close!(fd)
    })
  const all = (1n << 30n) - 1n
  for (let index = 0; index < preopenCount; index++) {
    const fd = 3 + index
    const opened = description(fd, true)
    let guest = fd
    while (descriptors.get(guest)) guest++
    descriptors.inherit(guest, {
      description: opened,
      resource: opened.resource,
      rightsBase: all,
      rightsInheriting: all,
    })
  }
  for (const [name, call] of Object.entries(original)) {
    const indices = descriptorArgumentIndices(name)
    if (!indices.length) continue
    wasi[name] = guard((...args) => {
      const error = translateDescriptorArguments(args, indices, descriptors)
      if (error !== undefined) return error
      return call(...args)
    })
  }
  if (original.path_open)
    wasi.path_open = guard((...args) => {
      const directory = nodeWasiDescriptor(descriptors.get(args[0]! >>> 0))
      if (directory === undefined) return 8
      const flags = args[7]!
      if (flags & ~FDFLAGS_MASK) return 28
      if (flags & UNSUPPORTED_SYNC_OPEN_FLAGS) return 58
      args[0] = directory
      const result = original.path_open!(...args)
      if (result !== 0) return result
      const ptr = args[8]! >>> 0
      const fd = views().view().getUint32(ptr, true)
      const isDir = isOpenedNativeDirectory(views, original.fd_fdstat_get, fd, ptr, args[4]!)
      const opened = description(fd, isDir, flags)
      try {
        const guest = descriptors.add(opened, {
          rightsBase: BigInt(args[5]!),
          rightsInheriting: BigInt(args[6]!),
        })
        views().view().setUint32(ptr, guest, true)
        return 0
      } catch (error) {
        if (!opened.references) original.fd_close!(fd)
        throw error
      }
    })
  for (const operation of [OpenAccess.READ, OpenAccess.WRITE] as const) {
    const name = `fd_${operation}`
    const call = wasi[name]!
    wasi[name] = guard((fd, ptr, count, result) => {
      const entry = descriptors.get(fd! >>> 0)
      if (!entry) return 8
      if (nodeWasiDescriptor(entry) !== undefined) return call(fd!, ptr!, count!, result!)
      if ((entry.rightsBase & (operation === OpenAccess.READ ? READ : WRITE)) === 0n) return 76
      const resource = entry.resource
      if (resource.kind !== NodeKinds.PIPE && resource.kind !== NodeKinds.TERMINAL) return 8
      const view = views().view()
      const chunks = Array.from({ length: count! }, (_, index) =>
        views().range(
          view.getUint32(ptr! + index * Iovec.Bytes, true),
          view.getUint32(ptr! + index * Iovec.Bytes + Iovec.BufLen, true),
        ),
      )
      const bytes = resource[operation](chunks)
      if (bytes < 0) return -bytes
      views().view().setUint32(result!, bytes, true)
      return 0
    })
  }
  function getDescriptorMetadata(
    name: "fd_fdstat_get" | "fd_filestat_get",
    call: NodeWasiImports["wasi_snapshot_preview1"][string] | undefined,
    fd: number,
    ptr: number,
  ): number {
    const entry = descriptors.get(fd! >>> 0)
    if (!entry) return 8
    const resource = entry.resource
    if (isNativeResource(resource)) {
      const result = call?.(fd!, ptr!) ?? 8
      if (name === "fd_fdstat_get" && result === 0)
        views()
          .view()
          .setUint16(ptr + Fdstat.Flags, resource.fdflags, true)
      return result
    }
    const nativeFd = "nativeFd" in resource ? resource.nativeFd : undefined
    if (typeof nativeFd === "number") {
      const error = original[name]?.(nativeFd, ptr!) ?? 8
      if (error !== 0 || name === "fd_filestat_get") return error
    } else {
      views()
        .range(ptr!, name === "fd_fdstat_get" ? Fdstat.Bytes : Filestat.Bytes)
        .fill(0)
      views()
        .view()
        .setUint8(
          ptr! + (name === "fd_fdstat_get" ? Fdstat.Filetype : Filestat.Filetype),
          resource.kind === NodeKinds.PIPE ? 6 : 2,
        )
    }
    const view = views().view()
    if (name === "fd_fdstat_get") {
      view.setBigUint64(ptr! + Fdstat.RightsBase, entry.rightsBase, true)
      view.setBigUint64(ptr! + Fdstat.RightsInheriting, entry.rightsInheriting, true)
    } else view.setBigUint64(ptr! + Filestat.Nlink, 1n, true)
    return 0
  }
  for (const name of ["fd_fdstat_get", "fd_filestat_get"] as const) {
    const call = wasi[name]
    wasi[name] = guard((fd, ptr) => getDescriptorMetadata(name, call, fd!, ptr!))
  }
  const setRights = wasi.fd_fdstat_set_rights
  wasi.fd_fdstat_set_rights = guard((fd, base, inheriting) => {
    const entry = descriptors.get(fd! >>> 0)
    if (!entry) return 8
    const rightsBase = BigInt(base!)
    const rightsInheriting = BigInt(inheriting!)
    if (
      (entry.rightsBase & rightsBase) !== rightsBase ||
      (entry.rightsInheriting & rightsInheriting) !== rightsInheriting
    )
      return 76
    const result =
      nodeWasiDescriptor(entry) === undefined ? 0 : (setRights?.(fd!, base!, inheriting!) ?? 8)
    if (result === 0) {
      entry.rightsBase = rightsBase
      entry.rightsInheriting = rightsInheriting
    }
    return result
  })
  wasi.fd_fdstat_set_flags = guard((fd, flags) => {
    const entry = descriptors.get(fd! >>> 0)
    if (!entry) return 8
    const resource = entry.resource
    if (!isNativeResource(resource)) return flags === 0 ? 0 : 58
    if (!(entry.rightsBase & RIGHT_FD_FDSTAT_SET_FLAGS)) return 76
    const invalidFlags = descriptorFlagError(flags!, resource.fdflags)
    if (invalidFlags) return invalidFlags
    const result = original.fd_fdstat_set_flags?.(resource.nodeWasiFd, flags!) ?? 8
    if (result !== 0) return result
    resource.fdflags = flags!
    if (resource.kind === NodeKinds.FILE) resource.append = (flags! & FDFLAG_APPEND) !== 0
    return 0
  })
  for (const name of ["fd_seek", "fd_tell", "fd_pread", "fd_pwrite"] as const) {
    const call = wasi[name]
    wasi[name] = guard((fd, ...args) => {
      const entry = descriptors.get(fd! >>> 0)
      if (!entry) return 8
      return nodeWasiDescriptor(entry) === undefined ? 70 : (call?.(fd!, ...args) ?? 8)
    })
  }
  wasi.fd_close = guard((fd) => (descriptors.close(fd! >>> 0) ? 0 : 8))
  wasi.fd_renumber = guard((from, to) => (descriptors.renumber(from! >>> 0, to! >>> 0) ? 0 : 8))
  installPoll(wasi, original.poll_oneoff, memory, descriptors, client, isSignalPending, guard)
}

const monotonicNow = performance.now.bind(performance)
const realtimeNow = Date.now.bind(Date)

function installPoll(
  wasi: NodeWasiImports["wasi_snapshot_preview1"],
  nativePoll: ((...args: number[]) => number) | undefined,
  memory: () => WebAssembly.Memory,
  descriptors: DescriptorTable,
  client: WorkerProcessClient,
  isSignalPending: () => boolean,
  guard: NodeWasiGuard,
): void {
  type Subscription = { ptr: number; type: number; fd: number; userdata: bigint; deadline: number }
  type Views = ReturnType<typeof memoryViews>
  type PollEvent = {
    error: number
    ready: boolean
    nbytes: bigint
    flags: number
    remaining: number
    nativeError: number
  }
  type PollState = { emitted: number; timeout: number }
  function restorePollSubscriptions(items: Subscription[], views: Views): void {
    for (const item of items) {
      if (item.type === 0) continue
      views.view().setUint32(item.ptr + SubscriptionFdReadwrite.Fd, item.fd, true)
    }
  }
  function pollNative(
    items: Subscription[],
    views: Views,
    input: number,
    output: number,
    count: number,
    result: number,
  ): number {
    for (const item of items) {
      if (item.type === 0) continue
      views
        .view()
        .setUint32(
          item.ptr + SubscriptionFdReadwrite.Fd,
          nodeWasiDescriptor(descriptors.get(item.fd))!,
          true,
        )
    }
    try {
      const error = nativePoll!(input, output, count, result)
      if (error === 0) markNativeEvents(items, views, output, result)
      return error
    } finally {
      restorePollSubscriptions(items, views)
    }
  }
  /** The marked flags for a native event on `item`'s descriptor (docs/host-abi.md#poll-state). */
  function nativeEventFlags(item: Subscription, error: number, hangup: boolean, nbytes: bigint) {
    const entry = descriptors.get(item.fd)
    if (!entry) return pollEventFlags(hangup, pollErrorState(error || EBADF))
    const readiness = {
      readable: item.type === EVENTTYPE_FD_READ,
      writable: item.type !== EVENTTYPE_FD_READ,
      hangup,
      nbytes: Number(nbytes),
      ...(error ? { error } : {}),
    }
    return pollEventFlags(
      hangup,
      pollState(entry.resource.kind, entry.rightsBase, item.type, readiness),
    )
  }
  /** Marks each fd event a native poll wrote with its descriptor's poll state. */
  function markNativeEvents(items: Subscription[], views: Views, output: number, result: number) {
    const view = views.view()
    const emitted = view.getUint32(result, true)
    for (let index = 0; index < emitted; index++) {
      const at = output + index * EventRecord.Bytes
      const type = view.getUint8(at + EventRecord.Type)
      const userdata = view.getBigUint64(at, true)
      const item = items.find((entry) => entry.type === type && entry.userdata === userdata)
      if (!item || type === EVENTTYPE_CLOCK) continue
      const error = view.getUint16(at + EventRecord.Error, true)
      const hangup = (view.getUint16(at + EventRecord.Flags, true) & EVENTRWFLAGS_HANGUP) !== 0
      const nbytes = view.getBigUint64(at + EventRecord.Nbytes, true)
      view.setUint16(at + EventRecord.Flags, nativeEventFlags(item, error, hangup, nbytes), true)
    }
  }
  function pollSubscription(
    item: Subscription,
    views: Views,
    at: number,
    result: number,
  ): PollEvent {
    const event = {
      error: 0,
      ready: true,
      nbytes: 0n,
      flags: 0,
      remaining: Infinity,
      nativeError: 0,
    }
    if (item.type === 0) {
      if (item.fd > 3) return { ...event, error: 28 }
      const remaining = item.deadline - monotonicNow()
      return { ...event, ready: remaining <= 0, remaining }
    }
    const entry = descriptors.get(item.fd)
    if (!entry)
      return { ...event, error: EBADF, flags: pollEventFlags(false, LinuxPollEvent.POLLNVAL) }
    if ((entry.rightsBase & POLL) === 0n)
      return { ...event, error: ENOTCAPABLE, flags: pollEventFlags(false, LinuxPollEvent.POLLERR) }
    const nativeFd = nodeWasiDescriptor(entry)
    if (nativeFd !== undefined) {
      views.view().setUint32(item.ptr + SubscriptionFdReadwrite.Fd, nativeFd, true)
      try {
        event.nativeError = nativePoll?.(item.ptr, at, 1, result) ?? 52
      } finally {
        views.view().setUint32(item.ptr + SubscriptionFdReadwrite.Fd, item.fd, true)
      }
      if (event.nativeError) return event
      event.ready = views.view().getUint32(result, true) !== 0
      if (!event.ready) return event
      const view = views.view()
      event.error = view.getUint16(at + EventRecord.Error, true)
      event.nbytes = view.getBigUint64(at + EventRecord.Nbytes, true)
      const hangup = (view.getUint16(at + EventRecord.Flags, true) & EVENTRWFLAGS_HANGUP) !== 0
      event.flags = nativeEventFlags(item, event.error, hangup, event.nbytes)
      return event
    }
    if (entry.resource.kind !== NodeKinds.PIPE && entry.resource.kind !== NodeKinds.TERMINAL)
      return { ...event, error: EBADF, flags: pollEventFlags(false, LinuxPollEvent.POLLNVAL) }
    const state = entry.resource.readiness()
    const polled = pollState(entry.resource.kind, entry.rightsBase, item.type, state)
    const hangup = pollHangup(entry.resource.kind, item.type, state)
    return {
      ...event,
      ready: pollStateReports(item.type, polled),
      error: state.error ?? 0,
      flags: pollEventFlags(hangup, polled),
      nbytes: item.type === EVENTTYPE_FD_READ ? BigInt(state.nbytes ?? 0) : 0n,
    }
  }
  function emitPollEvent(item: Subscription, event: PollEvent, views: Views, ptr: number): void {
    views.range(ptr, EventRecord.Bytes).fill(0)
    const view = views.view()
    view.setBigUint64(ptr, item.userdata, true)
    view.setUint16(ptr + EventRecord.Error, event.error, true)
    view.setUint8(ptr + EventRecord.Type, item.type)
    view.setBigUint64(ptr + EventRecord.Nbytes, BigInt(event.nbytes), true)
    view.setUint16(ptr + EventRecord.Flags, event.flags, true)
  }
  function emitPollSubscription(
    item: Subscription,
    views: Views,
    output: number,
    result: number,
    state: PollState,
  ): number {
    const event = pollSubscription(item, views, output + state.emitted * EventRecord.Bytes, result)
    if (event.nativeError) return event.nativeError
    state.timeout = Math.min(state.timeout, event.remaining)
    if (!event.ready) return 0
    emitPollEvent(item, event, views, output + state.emitted++ * EventRecord.Bytes)
    return 0
  }
  function emitPollSubscriptions(
    subscriptions: Subscription[],
    views: Views,
    output: number,
    result: number,
  ): PollState | number {
    const state = { emitted: 0, timeout: Infinity }
    for (const item of subscriptions) {
      const nativeError = emitPollSubscription(item, views, output, result, state)
      if (nativeError) return nativeError
    }
    return state
  }
  wasi.poll_oneoff = guard((input, output, count, result) => {
    if (!count) return 28
    if (isSignalPending()) return 27
    const views = memoryViews(memory())
    views.range(input!, count! * SubscriptionRecord.Bytes)
    views.range(output!, count! * EventRecord.Bytes)
    views.range(result!, WasiSize.Bytes)
    const initial = views.view()
    const subscriptions = Array.from({ length: count! }, (_, index) => {
      const ptr = input! + index * SubscriptionRecord.Bytes
      const type = initial.getUint8(ptr + SubscriptionRecord.Type)
      const fd = initial.getUint32(ptr + SubscriptionFdReadwrite.Fd, true)
      const delay = Number(initial.getBigUint64(ptr + SubscriptionClock.Timeout, true)) / 1e6
      const absolute = (initial.getUint16(ptr + SubscriptionClock.Flags, true) & 1) !== 0
      const clock = initial.getUint32(ptr + SubscriptionClock.Id, true)
      return {
        ptr,
        type,
        fd,
        userdata: initial.getBigUint64(ptr, true),
        deadline: absolute
          ? monotonicNow() + delay - (clock === 0 ? realtimeNow() : monotonicNow())
          : monotonicNow() + delay,
      }
    })
    if (subscriptions.some((item) => item.type > 2)) return 28
    if (
      nativePoll &&
      subscriptions.some((item) => item.type !== 0) &&
      subscriptions.every(
        (item) => item.type === 0 || nodeWasiDescriptor(descriptors.get(item.fd)) !== undefined,
      )
    )
      return pollNative(subscriptions, views, input!, output!, count!, result!)
    for (;;) {
      const expected = Atomics.load(client.wake, 0)
      guard(() => 0)()
      if (isSignalPending()) return 27
      const pollResult = emitPollSubscriptions(subscriptions, views, output!, result!)
      if (typeof pollResult === "number") return pollResult
      if (pollResult.emitted) {
        views.view().setUint32(result!, pollResult.emitted, true)
        return 0
      }
      Atomics.wait(client.wake, 0, expected, Math.max(0, Math.min(pollResult.timeout, 10)))
    }
  })
}
