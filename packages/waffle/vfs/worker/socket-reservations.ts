import { Errno, VfsErrnoError } from "../errno.js"
import {
  CanonicalOfd,
  MAX_OPEN_FDS_PER_PROCESS,
  type FdSlotReservation,
  type LastRefDrop,
  type ProcessFdTable,
  OfdResourceKind,
} from "../kernel/ofd.js"
import type { PinWordRegistry } from "../kernel/slot-table.js"
import type { HandledRequest } from "./page-replies.js"
import type { SocketDropSequence } from "./socket-drop-sequence.js"
import {
  KernelRequestType,
  kernelRequestGuard,
  type InstalledSocketFd,
  type KernelRequestOf,
  type ProcessContextRef,
  type ReservedSocketSlot,
  type SocketInstallSpec,
} from "./protocol.js"

const SOCKET_RESERVATION_REQUESTS = [
  KernelRequestType.GET_PROCESS_CONTEXT,
  KernelRequestType.INSTALL_SOCKET_FDS,
  KernelRequestType.RESERVE_SOCKET_SLOT,
  KernelRequestType.COMMIT_SOCKET_SLOT,
  KernelRequestType.CANCEL_SOCKET_SLOT,
  KernelRequestType.CANCEL_WORKER_SOCKET_RESERVATIONS,
  KernelRequestType.REGISTER_PIN_TABLE,
  KernelRequestType.UNREGISTER_PIN_TABLE,
] as const

export type SocketReservationRequest = KernelRequestOf<(typeof SOCKET_RESERVATION_REQUESTS)[number]>

/** The process-context, socket-slot and pin-table requests `SocketReservations` answers. */
export const isSocketReservationRequest = kernelRequestGuard(SOCKET_RESERVATION_REQUESTS)

export interface SocketProcessContext {
  readonly contextKey: bigint
  readonly incarnation: bigint
  readonly alive: boolean
  readonly fds: ProcessFdTable
}

export interface SocketProcessLookup {
  requireProcess(context: number): SocketProcessContext
  getByContextKey(contextKey: bigint): SocketProcessContext | undefined
  onContextRelease(listener: (contextKey: bigint) => void): () => void
}

interface PendingSocketReservation {
  readonly id: number
  readonly contextKey: bigint
  readonly contextIncarnation: bigint
  readonly ownerToken: number
  readonly reservation: FdSlotReservation
}

export interface SocketReservationTrackerOptions {
  readonly processTable: SocketProcessLookup
  readonly pinRegistry: PinWordRegistry
  readonly drops: SocketDropSequence
  readonly onLastFdClosed: (drop: LastRefDrop) => void
  readonly onLastRef: (drop: LastRefDrop) => void
}

function addToIndex<K>(index: Map<K, Set<number>>, key: K, id: number): void {
  let set = index.get(key)
  if (!set) {
    set = new Set()
    index.set(key, set)
  }
  set.add(id)
}

function removeFromIndex<K>(index: Map<K, Set<number>>, key: K, id: number): void {
  const set = index.get(key)
  if (!set) return
  set.delete(id)
  if (set.size === 0) index.delete(key)
}

/**
 * Trusted fs-kernel tracker for transactional socket fd installation and pre-publication
 * reservations (`installSocketFds`, `reserveSocketSlot`, `commitSocketSlot`, `cancelSocketSlot`,
 * `cancelWorkerSocketReservations`). Canonical slot publication is the single commit point; once
 * committed, the owning process context owns the descriptor until close or process exit.
 */
export class SocketReservationTracker {
  private readonly processTable: SocketProcessLookup
  private readonly pinRegistry: PinWordRegistry
  private readonly drops: SocketDropSequence
  private readonly onLastFdClosed: (drop: LastRefDrop) => void
  private readonly onLastRef: (drop: LastRefDrop) => void
  private readonly byId = new Map<number, PendingSocketReservation>()
  private readonly byContextKey = new Map<bigint, Set<number>>()
  private readonly byOwnerToken = new Map<number, Set<number>>()
  private readonly fencedOwners = new Set<number>()
  private readonly unsubscribeContextRelease: () => void
  private nextReservationId = 1

  constructor(options: SocketReservationTrackerOptions) {
    this.processTable = options.processTable
    this.pinRegistry = options.pinRegistry
    this.drops = options.drops
    this.onLastFdClosed = options.onLastFdClosed
    this.onLastRef = options.onLastRef
    this.unsubscribeContextRelease = this.processTable.onContextRelease((contextKey) => {
      this.cancelContext(contextKey)
    })
  }

  getProcessContext(context: number): ProcessContextRef {
    const proc = this.processTable.requireProcess(context)
    return { contextKey: proc.contextKey, contextIncarnation: proc.incarnation }
  }

  installSocketFds(
    contextKey: bigint,
    contextIncarnation: bigint,
    ownerToken: number,
    endpoints: readonly SocketInstallSpec[],
  ): readonly InstalledSocketFd[] {
    if (this.fencedOwners.has(ownerToken)) {
      throw new VfsErrnoError(Errno.ECANCELED, `Worker owner ${ownerToken} was cancelled`)
    }
    if (endpoints.length === 0) {
      throw new VfsErrnoError(Errno.EINVAL, "installSocketFds requires at least one endpoint")
    }
    const proc = this.requireContext(contextKey, contextIncarnation)
    const slots = this.reserveAll(proc, endpoints.length)
    const installed: InstalledSocketFd[] = []
    for (let i = 0; i < endpoints.length; i++) {
      const spec = endpoints[i]!
      const ofd = this.createSocketOfd(spec)
      const fd = slots[i]!.commit(ofd, {
        cloexec: spec.cloexec,
        rights: spec.rights,
        retain: false,
      })
      installed.push({
        fd,
        slotIncarnation: proc.fds.require(fd).slotIncarnation,
      })
    }
    return installed
  }

  reserveSocketSlot(
    contextKey: bigint,
    contextIncarnation: bigint,
    ownerToken: number,
  ): ReservedSocketSlot {
    if (this.fencedOwners.has(ownerToken)) {
      throw new VfsErrnoError(Errno.ECANCELED, `Worker owner ${ownerToken} was cancelled`)
    }
    const proc = this.requireContext(contextKey, contextIncarnation)
    const reservation = proc.fds.reserveSlot(0)
    const id = this.nextReservationId++
    this.byId.set(id, {
      id,
      contextKey,
      contextIncarnation,
      ownerToken,
      reservation,
    })
    addToIndex(this.byContextKey, contextKey, id)
    addToIndex(this.byOwnerToken, ownerToken, id)
    return { reservationId: id, fd: reservation.fd }
  }

  commitSocketSlot(reservationId: number, spec: SocketInstallSpec): InstalledSocketFd {
    const record = this.takeRecord(reservationId)
    if (!record || this.fencedOwners.has(record.ownerToken)) {
      record?.reservation.release()
      throw new VfsErrnoError(
        Errno.ECANCELED,
        `Socket slot reservation ${reservationId} was cancelled or already committed`,
      )
    }
    const proc = this.processTable.getByContextKey(record.contextKey)
    if (!proc || !proc.alive || proc.incarnation !== record.contextIncarnation) {
      record.reservation.release()
      throw new VfsErrnoError(Errno.ESRCH, `Context ${record.contextKey} is no longer active`)
    }
    const ofd = this.createSocketOfd(spec)
    const fd = record.reservation.commit(ofd, {
      cloexec: spec.cloexec,
      rights: spec.rights,
      retain: false,
    })
    return {
      fd,
      slotIncarnation: proc.fds.require(fd).slotIncarnation,
    }
  }

  cancelSocketSlot(reservationId: number): void {
    const record = this.takeRecord(reservationId)
    record?.reservation.release()
  }

  cancelWorkerSocketReservations(ownerToken: number): void {
    this.fencedOwners.add(ownerToken)
    const ids = this.byOwnerToken.get(ownerToken)
    if (!ids) return
    for (const id of Array.from(ids)) {
      this.cancelSocketSlot(id)
    }
  }

  cancelContext(contextKey: bigint): void {
    const ids = this.byContextKey.get(contextKey)
    if (!ids) return
    for (const id of Array.from(ids)) {
      this.cancelSocketSlot(id)
    }
  }

  /** Map a router's pin table and drop sequence; returns the number the sequence starts at. */
  registerPinTable(tableId: number, sab: SharedArrayBuffer, drops: SharedArrayBuffer): number {
    if (!(sab instanceof SharedArrayBuffer) || sab.byteLength === 0 || (sab.byteLength & 3) !== 0) {
      throw new VfsErrnoError(
        Errno.EINVAL,
        "registerPinTable requires a non-empty 4-byte aligned SharedArrayBuffer",
      )
    }
    this.pinRegistry.registerTable(tableId, new Int32Array(sab))
    try {
      return this.drops.register(tableId, drops)
    } catch (error) {
      this.pinRegistry.unregisterTable(tableId)
      throw error
    }
  }

  unregisterPinTable(tableId: number): void {
    this.drops.unregister(tableId)
    this.pinRegistry.unregisterTable(tableId)
  }

  dispatch(req: SocketReservationRequest): HandledRequest {
    switch (req.type) {
      case KernelRequestType.GET_PROCESS_CONTEXT:
        return { response: { id: req.id, ok: true, result: this.getProcessContext(req.context) } }
      case KernelRequestType.INSTALL_SOCKET_FDS:
        return {
          response: {
            id: req.id,
            ok: true,
            result: this.installSocketFds(
              req.contextKey,
              req.contextIncarnation,
              req.ownerToken,
              req.endpoints,
            ),
          },
        }
      case KernelRequestType.RESERVE_SOCKET_SLOT: {
        const reserved = this.reserveSocketSlot(
          req.contextKey,
          req.contextIncarnation,
          req.ownerToken,
        )
        return {
          response: { id: req.id, ok: true, result: reserved },
          settle: (delivered) => {
            if (!delivered) this.cancelSocketSlot(reserved.reservationId)
          },
        }
      }
      case KernelRequestType.COMMIT_SOCKET_SLOT:
        return {
          response: {
            id: req.id,
            ok: true,
            result: this.commitSocketSlot(req.reservationId, {
              endpointId: req.endpointId,
              datagram: req.datagram,
              cloexec: req.cloexec,
              nonBlock: req.nonBlock,
              rights: req.rights,
              label: req.label,
            }),
          },
        }
      case KernelRequestType.CANCEL_SOCKET_SLOT:
        this.cancelSocketSlot(req.reservationId)
        return { response: { id: req.id, ok: true } }
      case KernelRequestType.CANCEL_WORKER_SOCKET_RESERVATIONS:
        this.cancelWorkerSocketReservations(req.ownerToken)
        return { response: { id: req.id, ok: true } }
      case KernelRequestType.REGISTER_PIN_TABLE:
        return {
          response: {
            id: req.id,
            ok: true,
            result: this.registerPinTable(req.tableId, req.sab, req.drops),
          },
          settle: (delivered) => {
            if (!delivered) this.unregisterPinTable(req.tableId)
          },
        }
      case KernelRequestType.UNREGISTER_PIN_TABLE:
        this.unregisterPinTable(req.tableId)
        return { response: { id: req.id, ok: true } }
    }
  }

  dispose(): void {
    this.unsubscribeContextRelease()
    for (const id of Array.from(this.byId.keys())) {
      this.cancelSocketSlot(id)
    }
    this.drops.clear()
    this.pinRegistry.unregisterAllTables()
  }

  private requireContext(contextKey: bigint, contextIncarnation: bigint): SocketProcessContext {
    const proc = this.processTable.getByContextKey(contextKey)
    if (!proc || !proc.alive || proc.incarnation !== contextIncarnation) {
      throw new VfsErrnoError(Errno.ESRCH, `Context ${contextKey} is not active`)
    }
    return proc
  }

  private reserveAll(proc: SocketProcessContext, count: number): FdSlotReservation[] {
    const slots: FdSlotReservation[] = []
    let nextMin = 0
    try {
      for (let i = 0; i < count; i++) {
        if (nextMin >= MAX_OPEN_FDS_PER_PROCESS) {
          throw new VfsErrnoError(Errno.EMFILE, "Too many open file descriptors")
        }
        const slot = proc.fds.reserveSlot(nextMin)
        slots.push(slot)
        nextMin = slot.fd + 1
      }
      return slots
    } catch (err) {
      for (const slot of slots) slot.release()
      throw err
    }
  }

  private createSocketOfd(spec: SocketInstallSpec): CanonicalOfd {
    const { endpointId, datagram } = spec
    return new CanonicalOfd(
      { kind: OfdResourceKind.SOCKET_END, endpointId, datagram },
      {
        label: spec.label ?? `socket:${endpointId}`,
        nonBlock: spec.nonBlock,
        pinRegistry: this.pinRegistry,
        onLastFdClosed: this.onLastFdClosed,
        onLastRef: this.onLastRef,
      },
    )
  }

  private takeRecord(reservationId: number): PendingSocketReservation | undefined {
    const record = this.byId.get(reservationId)
    if (!record) return undefined
    this.byId.delete(reservationId)
    removeFromIndex(this.byContextKey, record.contextKey, reservationId)
    removeFromIndex(this.byOwnerToken, record.ownerToken, reservationId)
    return record
  }
}
