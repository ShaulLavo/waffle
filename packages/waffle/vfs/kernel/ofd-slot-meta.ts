import { OpenAccess } from "../../core/open-access.js";
import { DeviceEndpoint, deviceEndpointId, PipeDirection } from "../../core/slot-kind.js";
import type { VfsOpenFile } from "../ofd.js";
import type { FifoEnd } from "./fifo.js";
import type { CanonicalOfdResource } from "./ofd.js";
import { OfdResourceKind } from "./ofd-resource-kind.js";
import { SlotAccess, SlotKind, type SlotKindValue } from "./slot-table.js";

// How a description's resource appears in the shared slot table: its slot kind, endpoint id and
// the accesses a lane may make through it without asking the kernel.

const SLOT_ACCESS_ALL =
  SlotAccess.READ |
  SlotAccess.WRITE |
  SlotAccess.SEEK |
  SlotAccess.STAT |
  SlotAccess.DUP |
  SlotAccess.IOCTL |
  SlotAccess.CONNECT |
  SlotAccess.SYNC |
  SlotAccess.POLL |
  SlotAccess.LOCK |
  SlotAccess.SHUTDOWN |
  SlotAccess.SET_FLAGS;

function accessMaskForDirection(direction: PipeDirection): number {
  if (direction === PipeDirection.READ) return SLOT_ACCESS_ALL & ~SlotAccess.WRITE;
  return SLOT_ACCESS_ALL & ~SlotAccess.READ;
}

function accessMaskForPipeEnd(direction: PipeDirection, fifo: FifoEnd | undefined): number {
  if (fifo?.access === OpenAccess.READWRITE) return SLOT_ACCESS_ALL;
  return accessMaskForDirection(direction);
}

function accessMaskForVfs(access: VfsOpenFile["access"]): number {
  if (access === OpenAccess.READ) return SLOT_ACCESS_ALL & ~SlotAccess.WRITE;
  if (access === OpenAccess.WRITE) return SLOT_ACCESS_ALL & ~SlotAccess.READ;
  return SLOT_ACCESS_ALL;
}

export function slotMetaForResource(resource: CanonicalOfdResource): {
  readonly kind: SlotKindValue;
  readonly endpointId: number;
  readonly append: boolean;
  readonly datagram: boolean;
  readonly accessMask: number;
  readonly relay: boolean;
} {
  switch (resource.kind) {
    case OfdResourceKind.VFS:
      return {
        kind: SlotKind.VFS,
        endpointId: 0,
        append: resource.file.append,
        datagram: false,
        accessMask: accessMaskForVfs(resource.file.access),
        relay: false,
      };
    case OfdResourceKind.PIPE_END:
      return {
        kind: SlotKind.PIPE,
        endpointId: resource.endpointId,
        append: false,
        datagram: false,
        accessMask: accessMaskForPipeEnd(resource.direction, resource.fifo),
        relay: resource.fifo !== undefined,
      };
    case OfdResourceKind.SOCKET_END:
      return {
        kind: SlotKind.SOCKET,
        endpointId: resource.endpointId,
        append: false,
        datagram: resource.datagram,
        accessMask: SLOT_ACCESS_ALL,
        relay: false,
      };
    case OfdResourceKind.TTY:
      return {
        kind: SlotKind.TTY,
        endpointId: resource.endpointId,
        append: false,
        datagram: false,
        accessMask: SLOT_ACCESS_ALL,
        relay: false,
      };
    case OfdResourceKind.DEVICE:
      return {
        kind: SlotKind.DEVICE,
        endpointId: deviceEndpointId(resource.deviceKind, resource.unit),
        append: false,
        datagram: false,
        accessMask: SLOT_ACCESS_ALL,
        // A host stream's callbacks live in the realm that made it, and a synthetic file's shared
        // cursor in the realm that opened it: another lane reaches them only some other way.
        relay: resource.deviceKind === DeviceEndpoint.HOST_STREAM || resource.cursor !== undefined,
      };
  }
}
