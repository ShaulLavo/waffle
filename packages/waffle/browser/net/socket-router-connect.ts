// Connection setup on stream sockets: `connect` (TCP here, `AF_UNIX` and datagram associations
// in their own modules) and the single-commit lossless `accept4`.
import {
  EAGAIN,
  EAFNOSUPPORT,
  EBADF,
  ECANCELED,
  EINPROGRESS,
  EINVAL,
  ENOTSUP,
  ESRCH,
} from "../../core/control/errno.js";
import { SlotAccess } from "../../vfs/kernel/slot-table.js";
import type { ReservedSocketSlot } from "../../vfs/worker/protocol.js";
import type { ConnectAttempt, KernelSocketAddr, KernelSocketEndpoint } from "./endpoints.js";
import { ConnectOutcome, OpInterrupt, SocketCallResult, SocketState } from "./net-constants.js";
import {
  NET_DOMAIN_INET4,
  NET_DOMAIN_INET6,
  NET_DOMAIN_UNSPEC,
  NET_SOCK_CLOEXEC,
  NET_SOCK_FLAGS_MASK,
  NET_SOCK_NONBLOCK,
  decodeWireSockAddr,
  encodeWireSockAddr,
} from "./socket-lane-layout.js";
import { connectDatagram } from "./socket-router-datagram.js";
import {
  accessToSocketRights,
  doneReply,
  mapFsError,
  restartReply,
  type ReplySpec,
} from "./socket-router-helpers.js";
import {
  isOpCancelled,
  waitEndpointChange,
  withClaim,
  type ActiveOpControl,
  type AttachedLane,
  type SocketOpServices,
} from "./socket-router-lane.js";
import { connectUnix } from "./socket-router-unix.js";

/** The accept queue has an entry no other accept has claimed. */
const ACCEPT_READY = "ready";

export async function opConnect(
  services: SocketOpServices,
  lane: AttachedLane,
  control: ActiveOpControl,
  payload: Uint8Array,
): Promise<ReplySpec> {
  return withClaim(services, lane, SlotAccess.CONNECT, async (claimed) => {
    const datagram = claimed.endpoint.datagram;
    if (datagram) {
      const egress = lane.activeContext.egress;
      return connectDatagram(datagram, payload, egress, () => isOpCancelled(lane, control));
    }
    if (payload.byteLength === 1 && payload[0] === NET_DOMAIN_UNSPEC) {
      return doneReply(EAFNOSUPPORT);
    }
    const addr = decodeWireSockAddr(payload);
    if (!addr) return doneReply(EINVAL);
    if (addr.domain !== claimed.endpoint.domain) return doneReply(EINVAL);
    const nonBlock = claimed.snapshot.nonBlock;
    if (addr.domain === NET_DOMAIN_INET4 || addr.domain === NET_DOMAIN_INET6) {
      return await connectTcp(services, lane, control, claimed.endpoint, addr, nonBlock);
    }
    return await connectUnix(services, lane, control, claimed.endpoint, addr, nonBlock);
  });
}

async function connectTcp(
  services: SocketOpServices,
  lane: AttachedLane,
  control: ActiveOpControl,
  endpoint: KernelSocketEndpoint,
  addr: KernelSocketAddr,
  nonBlock: boolean,
): Promise<ReplySpec> {
  if (endpoint.fdsClosed) return doneReply(EBADF);
  if (lane.detached) return doneReply(ECANCELED);
  if (isOpCancelled(lane, control)) return restartReply(true);
  const shouldAbort = nonBlock ? undefined : () => isOpCancelled(lane, control);
  const egress = lane.activeContext.egress;
  const result = services.sockets.connectTcp(endpoint, addr, egress?.connect, shouldAbort);
  if (result.kind === SocketState.Connected) return doneReply(0);
  if (result.kind === SocketCallResult.Error) return doneReply(result.errno);
  if (result.kind !== ConnectOutcome.Pending) return doneReply(EAGAIN);
  if (nonBlock) return doneReply(EINPROGRESS);
  return waitConnectComplete(lane, control, endpoint, result.attempt);
}

async function waitConnectComplete(
  lane: AttachedLane,
  control: ActiveOpControl,
  endpoint: KernelSocketEndpoint,
  attempt: ConnectAttempt,
): Promise<ReplySpec> {
  while (attempt.outcome.kind === ConnectOutcome.Pending) {
    if (endpoint.fdsClosed) return doneReply(EBADF);
    if (lane.detached) {
      endpoint.abortPendingConnect();
      break;
    }
    if (isOpCancelled(lane, control)) {
      endpoint.abortPendingConnect();
      break;
    }
    const reason = await waitEndpointChange(lane, control, endpoint, 0);
    if (attempt.outcome.kind !== ConnectOutcome.Pending) break;
    if (reason === OpInterrupt.Detached || reason === OpInterrupt.Cancelled) {
      endpoint.abortPendingConnect();
      break;
    }
  }
  switch (attempt.outcome.kind) {
    case SocketState.Connected:
      return doneReply(0);
    case ConnectOutcome.Failed:
      endpoint.takeSoError();
      return doneReply(attempt.outcome.errno);
    case ConnectOutcome.Retired:
      return doneReply(EBADF);
    case ConnectOutcome.Cancelled:
    case ConnectOutcome.Pending:
      if (lane.detached) return doneReply(ECANCELED);
      return restartReply(true);
  }
}

export async function opAccept4(
  services: SocketOpServices,
  lane: AttachedLane,
  control: ActiveOpControl,
  flags: number,
): Promise<ReplySpec> {
  if ((flags & ~NET_SOCK_FLAGS_MASK) !== 0) return doneReply(EINVAL);
  const cloexec = (flags & NET_SOCK_CLOEXEC) !== 0;
  const nonBlock = (flags & NET_SOCK_NONBLOCK) !== 0;
  return withClaim(services, lane, SlotAccess.CONNECT, async (claimed) => {
    const listener = claimed.endpoint;
    if (listener.datagram) return doneReply(ENOTSUP);
    if (listener.state !== SocketState.Listening) return doneReply(EINVAL);
    const listenerNonBlock = claimed.snapshot.nonBlock;
    const acceptedRights = accessToSocketRights(claimed.snapshot.access);
    return await accept4Loop(
      services,
      lane,
      control,
      listener,
      listenerNonBlock,
      cloexec,
      nonBlock,
      acceptedRights,
    );
  });
}

async function accept4Loop(
  services: SocketOpServices,
  lane: AttachedLane,
  control: ActiveOpControl,
  listener: KernelSocketEndpoint,
  listenerNonBlock: boolean,
  cloexec: boolean,
  nonBlock: boolean,
  acceptedRights: bigint,
): Promise<ReplySpec> {
  const fs = services.fs;
  for (;;) {
    const ready = await waitUnclaimedAccept(lane, control, listener, listenerNonBlock);
    if (ready !== ACCEPT_READY) return ready;
    // Reserve slot strictly BEFORE claiming any queue entry (lossless EMFILE, §4.3).
    const ctx = lane.activeContext;
    let reserved: ReservedSocketSlot;
    try {
      reserved = await fs.reserveSocketSlot({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        ownerToken: lane.ownerToken,
      });
    } catch (error) {
      return doneReply(mapFsError(error));
    }
    if (lane.detached || listener.fdsClosed || isOpCancelled(lane, control)) {
      await fs.cancelSocketSlot(reserved.reservationId).catch(() => {});
      if (listener.fdsClosed) return doneReply(EBADF);
      if (lane.detached) return doneReply(ECANCELED);
      return restartReply(false);
    }
    const peer = listener.claimNextAccept(reserved.reservationId);
    if (!peer) {
      await fs.cancelSocketSlot(reserved.reservationId).catch(() => {});
      if (listenerNonBlock) return doneReply(EAGAIN);
      continue;
    }
    const commitResult = await commitAcceptedPeer(
      services,
      lane,
      control,
      listener,
      reserved.reservationId,
      peer,
      cloexec,
      nonBlock,
      acceptedRights,
    );
    if (commitResult !== undefined) return commitResult;
  }
}

async function waitUnclaimedAccept(
  lane: AttachedLane,
  control: ActiveOpControl,
  listener: KernelSocketEndpoint,
  nonBlock: boolean,
): Promise<typeof ACCEPT_READY | ReplySpec> {
  for (;;) {
    if (listener.fdsClosed) return doneReply(EBADF);
    if (lane.detached) return doneReply(ECANCELED);
    if (isOpCancelled(lane, control)) return restartReply(false);
    if (listener.pendingAccepts.some((entry) => entry.claimedBy === undefined)) {
      return ACCEPT_READY;
    }
    if (nonBlock) return doneReply(EAGAIN);
    await waitEndpointChange(lane, control, listener, 0);
  }
}

async function commitAcceptedPeer(
  services: SocketOpServices,
  lane: AttachedLane,
  control: ActiveOpControl,
  listener: KernelSocketEndpoint,
  reservationId: number,
  peer: KernelSocketEndpoint,
  cloexec: boolean,
  nonBlock: boolean,
  rights: bigint,
): Promise<ReplySpec | undefined> {
  const fs = services.fs;
  control.onCancel = () => {
    void fs.cancelSocketSlot(reservationId).catch(() => {});
  };
  if (isOpCancelled(lane, control)) {
    void fs.cancelSocketSlot(reservationId).catch(() => {});
  }
  try {
    const installed = await fs.commitSocketSlot({
      reservationId,
      endpointId: peer.id,
      datagram: peer.datagram !== undefined,
      cloexec,
      nonBlock,
      rights,
    });
    control.onCancel = undefined;
    // Single commit point succeeded: dequeue peer and return the committed fd even if cancel raced.
    listener.commitClaimedAccept(reservationId);
    const encodedPeer = peer.peerAddr ? encodeWireSockAddr(peer.peerAddr) : undefined;
    return doneReply(
      0,
      installed.fd,
      installed.slotIncarnation,
      cloexec ? 1 : 0,
      nonBlock ? 1 : 0,
      encodedPeer,
    );
  } catch (error) {
    control.onCancel = undefined;
    listener.releaseClaimedAccept(reservationId);
    const errno = mapFsError(error);
    if (errno === ECANCELED && isOpCancelled(lane, control) && !lane.detached) {
      return restartReply(false);
    }
    return doneReply(errno === ESRCH ? EBADF : errno);
  }
}
