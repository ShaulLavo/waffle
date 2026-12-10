import { readOutcome } from "../outcome.js";
import type { TtyCaller } from "../tty/caller.js";
import {
  encodeTtyDescriptorReply,
  TTY_DESCRIPTOR_ENDPOINT_ID_OFFSET,
  type TtyParkContext,
} from "../tty/controller.js";
import { TtyIoctl, TtyOpenFlag } from "../tty/table.js";
import { ProcessErrno, ProcessError } from "../types.js";
import { readOwnerCallerMembership } from "./groups.js";
import { OwnerRequestKind, type DecodedOwnerRequest } from "./request-codec.js";
import type { OwnerImage } from "./spawn.js";

export type DecodedTtyOwnerRequest = Extract<
  DecodedOwnerRequest,
  {
    readonly kind:
      | typeof OwnerRequestKind.TTY_OPENPT
      | typeof OwnerRequestKind.TTY_OPEN_PEER
      | typeof OwnerRequestKind.TTY_OPEN_SLAVE
      | typeof OwnerRequestKind.TTY_OPEN_CTTY
      | typeof OwnerRequestKind.TTY_READ
      | typeof OwnerRequestKind.TTY_WRITE
      | typeof OwnerRequestKind.TTY_IOCTL
      | typeof OwnerRequestKind.TTY_CLOSE
      | typeof OwnerRequestKind.TTY_DESCRIBE;
  }
>;

export type GuestTtyDispatchResult =
  | { readonly parked: true }
  | { readonly parked: false; readonly result: number; readonly replyPayload?: Uint8Array };

interface ChildTtySignalFlags {
  readonly sigttinSuppressed?: boolean;
  readonly sigttinHandled?: boolean;
  readonly sigttouSuppressed?: boolean;
  readonly sigttouHandled?: boolean;
}

function trackChildTtyOpen(image: OwnerImage, endpointId: number): void {
  const holds = image.forkReservation?.childTtyHolds;
  if (!holds) return;
  holds.set(endpointId, (holds.get(endpointId) ?? 0) + 1);
}

function trackChildPeerIoctl(
  image: OwnerImage,
  request: number,
  result: number,
  payload: Uint8Array | undefined,
): void {
  if (request !== TtyIoctl.TIOCGPTPEER || result !== 0 || !payload) return;
  if (payload.byteLength < TTY_DESCRIPTOR_ENDPOINT_ID_OFFSET + Uint32Array.BYTES_PER_ELEMENT)
    return;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  trackChildTtyOpen(image, view.getUint32(TTY_DESCRIPTOR_ENDPOINT_ID_OFFSET, true));
}

function trackChildTtyClose(image: OwnerImage, endpointId: number): void {
  const holds = image.forkReservation?.childTtyHolds;
  const count = holds?.get(endpointId);
  if (!holds || !count) return;
  if (count > 1) holds.set(endpointId, count - 1);
  else holds.delete(endpointId);
}

export function buildOwnerTtyCaller(
  image: OwnerImage,
  isCurrent: boolean,
  childSignals?: ChildTtySignalFlags,
): TtyCaller {
  if (!isCurrent) throw new ProcessError(ProcessErrno.SRCH, "image is no longer current");
  const member = readOwnerCallerMembership(image.handle);
  if (readOutcome(member.row.signals.outcome)) {
    throw new ProcessError(ProcessErrno.SRCH, "process has exited");
  }
  const forkChild = image.forkReservation !== undefined || image.activeChildContext !== undefined;
  return {
    imageKey: image.key,
    holder: image.holder,
    pid: image.handle.pid,
    logicalPid: member.logicalPid,
    pgid: member.pgid,
    sid: member.sid,
    uid: image.caller.uid,
    gid: image.caller.gid,
    groups: image.caller.groups,
    ...(forkChild
      ? {
          forkChild: true as const,
          forkChildSigttinSuppressed: childSignals?.sigttinSuppressed === true,
          forkChildSigttinHandled: childSignals?.sigttinHandled === true,
          forkChildSigttouSuppressed: childSignals?.sigttouSuppressed === true,
          forkChildSigttouHandled: childSignals?.sigttouHandled === true,
        }
      : {}),
  };
}

/** Dispatch one owner-serialized guest TTY request for `image`. */
export function serveGuestTtyRequest(
  image: OwnerImage,
  frame: DecodedTtyOwnerRequest,
  isCurrent: boolean,
  parkContext: () => TtyParkContext,
): GuestTtyDispatchResult {
  switch (frame.kind) {
    case OwnerRequestKind.TTY_OPENPT: {
      const desc = image.root.ttys.openPtmx(buildOwnerTtyCaller(image, isCurrent), frame.flags);
      trackChildTtyOpen(image, desc.endpointId);
      return { parked: false, result: 0, replyPayload: encodeTtyDescriptorReply(desc) };
    }
    case OwnerRequestKind.TTY_OPEN_PEER: {
      const flags = image.forkReservation ? frame.flags | TtyOpenFlag.NOCTTY : frame.flags;
      const desc = image.root.ttys.openPeerByMaster(
        buildOwnerTtyCaller(image, isCurrent),
        frame.masterEndpointId,
        flags,
      );
      trackChildTtyOpen(image, desc.endpointId);
      return { parked: false, result: 0, replyPayload: encodeTtyDescriptorReply(desc) };
    }
    case OwnerRequestKind.TTY_OPEN_SLAVE: {
      const flags = image.forkReservation ? frame.flags | TtyOpenFlag.NOCTTY : frame.flags;
      const desc = image.root.ttys.openSlaveBySlot(
        buildOwnerTtyCaller(image, isCurrent),
        frame.slot,
        frame.generation,
        flags,
      );
      trackChildTtyOpen(image, desc.endpointId);
      return { parked: false, result: 0, replyPayload: encodeTtyDescriptorReply(desc) };
    }
    case OwnerRequestKind.TTY_OPEN_CTTY: {
      const desc = image.root.ttys.openControllingTty(
        buildOwnerTtyCaller(image, isCurrent),
        frame.flags,
      );
      trackChildTtyOpen(image, desc.endpointId);
      return { parked: false, result: 0, replyPayload: encodeTtyDescriptorReply(desc) };
    }
    case OwnerRequestKind.TTY_READ: {
      const op = image.root.ttys.read(
        buildOwnerTtyCaller(image, isCurrent, {
          sigttinSuppressed: frame.sigttinSuppressed,
          sigttinHandled: frame.sigttinHandled,
        }),
        frame.endpointId,
        frame.maxBytes,
        frame.nonBlock,
        parkContext(),
      );
      if (op.kind === "parked") return { parked: true };
      return { parked: false, result: op.result, replyPayload: op.payload };
    }
    case OwnerRequestKind.TTY_WRITE: {
      const op = image.root.ttys.write(
        buildOwnerTtyCaller(image, isCurrent, {
          sigttouSuppressed: frame.sigttouSuppressed,
          sigttouHandled: frame.sigttouHandled,
        }),
        frame.endpointId,
        frame.bytes,
        frame.nonBlock,
        parkContext(),
      );
      if (op.kind === "parked") return { parked: true };
      return { parked: false, result: op.result };
    }
    case OwnerRequestKind.TTY_IOCTL: {
      const op = image.root.ttys.ioctl(
        buildOwnerTtyCaller(image, isCurrent, {
          sigttouSuppressed: frame.sigttouSuppressed,
          sigttouHandled: frame.sigttouHandled,
        }),
        frame.endpointId,
        frame.request,
        frame.argInt,
        frame.payload,
        parkContext(),
      );
      if (op.kind === "parked") return { parked: true };
      trackChildPeerIoctl(image, frame.request, op.result, op.payload);
      return { parked: false, result: op.result, replyPayload: op.payload };
    }
    case OwnerRequestKind.TTY_DESCRIBE: {
      const desc = image.root.ttys.describeHeld(
        buildOwnerTtyCaller(image, isCurrent),
        frame.endpointId,
      );
      return { parked: false, result: 0, replyPayload: encodeTtyDescriptorReply(desc) };
    }
    case OwnerRequestKind.TTY_CLOSE:
      buildOwnerTtyCaller(image, isCurrent);
      image.root.ttys.closeHold(image.holder, frame.endpointId);
      trackChildTtyClose(image, frame.endpointId);
      return { parked: false, result: 0 };
  }
}
