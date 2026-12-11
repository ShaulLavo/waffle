// The resource an endpoint slot names, checked as the kernel installs it: a pipe end of a pipe the
// kernel numbers, a terminal endpoint, or a device kind and one of its units.
import {
  DeviceEndpoint,
  deviceKindOf,
  deviceUnitOf,
  HostStreamUnit,
  PipeDirection,
  runtimeTerminalOf,
} from "../../core/slot-kind.js"
import { syntheticFileFromCode } from "../../core/synthetic-files.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { SlotGrant } from "./grant.js"
import type { CanonicalOfdResource } from "./ofd.js"
import { OfdResourceKind } from "./ofd-resource-kind.js"
import type { PipeRingBinding, TerminalBinding } from "./endpoint-holds.js"
import { SlotKind, type SlotKindValue } from "./slot-table.js"

/**
 * What an `INSTALL_ENDPOINT` names: a pipe end, a terminal endpoint or a device. A terminal
 * endpoint id is not checked against the caller's terminal holds: the owner area keeps those, so
 * a terminal slot is never proof of a hold and adopting one must check the hold there.
 */
export interface EndpointSlotRequest {
  readonly kind: SlotKindValue
  /** The terminal endpoint or the device kind; `0` for a pipe end, a new pipe of one end. */
  readonly endpointId: number
  /** A pipe's write end or a terminal pair's slave. */
  readonly secondary: boolean
  /** A terminal opened through `/dev/tty`. */
  readonly viaCtty?: boolean
  readonly cloexec: boolean
  readonly grant: SlotGrant
  /** A pipe end's ring, which the table holds for the installing lane when it can. */
  readonly ring?: PipeRingBinding
  /**
   * A terminal endpoint whose hold the installing lane hands the table, which holds it when it can:
   * the process's last slot of it then decides when the process owner's hold goes.
   */
  readonly terminal?: TerminalBinding
  /** A synthetic file's shared cursor, by the id its installing lane published it under. */
  readonly cursor?: SharedCursorBinding
}

/**
 * A synthetic file's shared cursor: the id its installing lane posted the cell under, and that
 * lane's fs context. The page serves the cell for the root that context belongs to.
 */
export interface SharedCursorBinding {
  readonly id: string
  readonly installer: number
}

/** What an `INSTALL_PIPE` asks for: both ends of a new pipe. */
export interface PipeSlotsRequest {
  readonly cloexec: boolean
  readonly readBase: bigint
  readonly writeBase: bigint
  /** The read and write ends' rings, which the table holds for the installing lane when it can. */
  readonly rings?: readonly [PipeRingBinding, PipeRingBinding]
}

const MAX_ENDPOINT_ID = 0xffff_ffff
/** Pipe `id`'s read end is endpoint `2 * id` and its write end `2 * id + 1`, within 32 bits. */
const MAX_PIPE_ID = 0x7fff_ffff
let nextPipeId = 1

/**
 * A new pipe id. Ids never wrap onto a live pipe: once every id is spent, new pipes fail with
 * ENFILE, as new terminals fail once terminal endpoint ids run out.
 */
export function allocatePipeId(): number {
  if (nextPipeId > MAX_PIPE_ID) throw new VfsErrnoError(Errno.ENFILE, "Pipe ids exhausted")
  return nextPipeId++
}

/** The endpoint id of pipe `pipeId`'s end in `direction`. */
export function pipeEndpointId(pipeId: number, direction: PipeDirection): number {
  return pipeId * 2 + (direction === PipeDirection.WRITE ? 1 : 0)
}

function requireEndpointId(endpointId: number): number {
  if (!Number.isInteger(endpointId) || endpointId <= 0 || endpointId > MAX_ENDPOINT_ID) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid endpoint ${endpointId}`)
  }
  return endpointId
}

/** Whether device `deviceKind` has a unit `unit`. */
function deviceHasUnit(deviceKind: number, unit: number): boolean {
  switch (deviceKind) {
    case DeviceEndpoint.NULL:
      return unit === 0
    case DeviceEndpoint.SYNTHETIC_FILE:
      return syntheticFileFromCode(unit) !== undefined
    case DeviceEndpoint.HOST_STREAM:
      return unit === HostStreamUnit.OPAQUE || runtimeTerminalOf(unit) !== undefined
    default:
      throw new VfsErrnoError(Errno.EINVAL, `Unknown device ${deviceKind}`)
  }
}

/**
 * The device resource endpoint `endpointId` names, with `cursor` for a synthetic file: refuses an
 * unknown device kind, a unit its kind does not have, and a cursor on anything but a synthetic file.
 */
function deviceResource(
  endpointId: number,
  cursor: SharedCursorBinding | undefined,
): CanonicalOfdResource {
  const deviceKind = deviceKindOf(endpointId)
  const unit = deviceUnitOf(endpointId)
  if (!deviceHasUnit(deviceKind, unit)) {
    throw new VfsErrnoError(Errno.EINVAL, `Device ${deviceKind} has no unit ${unit}`)
  }
  if (cursor === undefined) return { kind: OfdResourceKind.DEVICE, deviceKind, unit }
  if (deviceKind !== DeviceEndpoint.SYNTHETIC_FILE) {
    throw new VfsErrnoError(Errno.EINVAL, `Device ${deviceKind} has no shared cursor`)
  }
  return { kind: OfdResourceKind.DEVICE, deviceKind, unit, cursor }
}

export function pipeEndResource(pipeId: number, direction: PipeDirection): CanonicalOfdResource {
  return {
    kind: OfdResourceKind.PIPE_END,
    endpointId: pipeEndpointId(pipeId, direction),
    direction,
  }
}

/** Refuses `/dev/tty` on anything but a terminal pair's slave, as spawn validation does. */
function checkViaCtty(request: EndpointSlotRequest): void {
  if (!request.viaCtty) return
  if (request.kind === SlotKind.TTY && request.secondary) return
  throw new VfsErrnoError(Errno.EINVAL, "Only a terminal slave is opened through /dev/tty")
}

export function endpointResource(request: EndpointSlotRequest): CanonicalOfdResource {
  checkViaCtty(request)
  switch (request.kind) {
    case SlotKind.PIPE:
      if (request.endpointId !== 0) {
        throw new VfsErrnoError(Errno.EINVAL, "The kernel allocates pipe endpoints")
      }
      return pipeEndResource(
        allocatePipeId(),
        request.secondary ? PipeDirection.WRITE : PipeDirection.READ,
      )
    case SlotKind.TTY:
      return {
        kind: OfdResourceKind.TTY,
        endpointId: requireEndpointId(request.endpointId),
        role: request.secondary ? "slave" : "master",
        ...(request.viaCtty ? { viaCtty: true } : {}),
      }
    case SlotKind.DEVICE:
      return deviceResource(request.endpointId, request.cursor)
    case SlotKind.EMPTY:
    case SlotKind.VFS:
    case SlotKind.SOCKET:
    default:
      throw new VfsErrnoError(Errno.EINVAL, `Slot kind ${request.kind} is not an endpoint`)
  }
}
