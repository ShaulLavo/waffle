// Lane ops that never park: create sockets and install their descriptors, and bind, listen,
// name, configure or shut down one claimed socket.
import { EINVAL, EMFILE, ENOPROTOOPT, ENOTCONN } from "../../core/control/errno.js";
import { SlotAccess } from "../../vfs/kernel/slot-table.js";
import { SocketState } from "./net-constants.js";
import {
  NET_DOMAIN_INET4,
  NET_DOMAIN_INET6,
  NET_SOCK_CLOEXEC,
  NET_SOCK_FLAGS_MASK,
  NET_SOCK_NONBLOCK,
  NET_TYPE_MASK,
  decodeWireSockAddr,
  encodeWireSockAddr,
} from "./socket-lane-layout.js";
import {
  INITIAL_SOCKET_RIGHTS,
  defaultUnboundAddr,
  doneReply,
  mapFsError,
  type ReplySpec,
} from "./socket-router-helpers.js";
import { withClaim, type AttachedLane, type SocketOpServices } from "./socket-router-lane.js";
import { bindUnix } from "./socket-router-unix.js";

export async function opSocket(
  services: SocketOpServices,
  lane: AttachedLane,
  domain: number,
  typeWithFlags: number,
  protocol: number,
): Promise<ReplySpec> {
  const { sockets, fs } = services;
  const flags = typeWithFlags & ~NET_TYPE_MASK;
  if ((flags & ~NET_SOCK_FLAGS_MASK) !== 0) return doneReply(EINVAL);
  const baseType = typeWithFlags & NET_TYPE_MASK;
  const cloexec = (flags & NET_SOCK_CLOEXEC) !== 0;
  const nonBlock = (flags & NET_SOCK_NONBLOCK) !== 0;
  const created = sockets.createSocket(domain, baseType, protocol);
  if ("error" in created) return doneReply(created.error);
  const ctx = lane.activeContext;
  try {
    const [installed] = await fs.installSocketFds({
      contextKey: ctx.contextKey,
      contextIncarnation: ctx.contextIncarnation,
      ownerToken: lane.ownerToken,
      endpoints: [
        {
          endpointId: created.id,
          datagram: created.datagram !== undefined,
          cloexec,
          nonBlock,
          rights: INITIAL_SOCKET_RIGHTS,
        },
      ],
    });
    if (!installed) {
      sockets.onLastRef(created.id);
      return doneReply(EMFILE);
    }
    return doneReply(0, installed.fd, installed.slotIncarnation, cloexec ? 1 : 0, nonBlock ? 1 : 0);
  } catch (error) {
    sockets.onLastRef(created.id);
    return doneReply(mapFsError(error));
  }
}

export async function opSocketPair(
  services: SocketOpServices,
  lane: AttachedLane,
  domain: number,
  typeWithFlags: number,
  protocol: number,
): Promise<ReplySpec> {
  const { sockets, fs } = services;
  const flags = typeWithFlags & ~NET_TYPE_MASK;
  if ((flags & ~NET_SOCK_FLAGS_MASK) !== 0) return doneReply(EINVAL);
  const baseType = typeWithFlags & NET_TYPE_MASK;
  const cloexec = (flags & NET_SOCK_CLOEXEC) !== 0;
  const nonBlock = (flags & NET_SOCK_NONBLOCK) !== 0;
  const created = sockets.createSocketPair(domain, baseType, protocol);
  if ("error" in created) return doneReply(created.error);
  const [epA, epB] = created;
  const ctx = lane.activeContext;
  try {
    const installed = await fs.installSocketFds({
      contextKey: ctx.contextKey,
      contextIncarnation: ctx.contextIncarnation,
      ownerToken: lane.ownerToken,
      endpoints: [
        {
          endpointId: epA.id,
          datagram: epA.datagram !== undefined,
          cloexec,
          nonBlock,
          rights: INITIAL_SOCKET_RIGHTS,
        },
        {
          endpointId: epB.id,
          datagram: epB.datagram !== undefined,
          cloexec,
          nonBlock,
          rights: INITIAL_SOCKET_RIGHTS,
        },
      ],
    });
    if (installed.length !== 2) {
      sockets.onLastRef(epA.id);
      sockets.onLastRef(epB.id);
      return doneReply(EMFILE);
    }
    return doneReply(
      0,
      installed[0]!.fd,
      installed[0]!.slotIncarnation,
      installed[1]!.fd,
      installed[1]!.slotIncarnation,
    );
  } catch (error) {
    sockets.onLastRef(epA.id);
    sockets.onLastRef(epB.id);
    return doneReply(mapFsError(error));
  }
}

export async function opBind(
  services: SocketOpServices,
  lane: AttachedLane,
  payload: Uint8Array,
): Promise<ReplySpec> {
  return withClaim(services, lane, SlotAccess.CONNECT, async (claimed) => {
    const addr = decodeWireSockAddr(payload);
    if (!addr) return doneReply(EINVAL);
    if (addr.domain !== claimed.endpoint.domain) return doneReply(EINVAL);
    if (claimed.endpoint.datagram) return doneReply(claimed.endpoint.datagram.bind(addr));
    if (addr.domain === NET_DOMAIN_INET4 || addr.domain === NET_DOMAIN_INET6) {
      return doneReply(services.sockets.bindTcp(claimed.endpoint, addr));
    }
    return await bindUnix(services, lane, claimed.endpoint, addr);
  });
}

export function opListen(
  services: SocketOpServices,
  lane: AttachedLane,
  backlog: number,
): Promise<ReplySpec> {
  return withClaim(services, lane, SlotAccess.CONNECT, (claimed) => {
    return doneReply(services.sockets.listen(claimed.endpoint, backlog));
  });
}

export function opGetName(
  services: SocketOpServices,
  lane: AttachedLane,
  peer: boolean,
): Promise<ReplySpec> {
  return withClaim(services, lane, SlotAccess.STAT, (claimed) => {
    const ep = claimed.endpoint;
    if (peer) {
      if (ep.state !== SocketState.Connected || !ep.peerAddr) return doneReply(ENOTCONN);
      return doneReply(0, 0, 0, 0, 0, encodeWireSockAddr(ep.peerAddr));
    }
    const addr = ep.localAddr ?? defaultUnboundAddr(ep.domain);
    return doneReply(0, 0, 0, 0, 0, encodeWireSockAddr(addr));
  });
}

export function opGetSockOpt(
  services: SocketOpServices,
  lane: AttachedLane,
  level: number,
  optname: number,
): Promise<ReplySpec> {
  return withClaim(services, lane, SlotAccess.STAT, (claimed) => {
    const payload = claimed.endpoint.getOption(level, optname);
    if (!payload) return doneReply(ENOPROTOOPT);
    return doneReply(0, 0, 0, 0, 0, payload);
  });
}

export function opSetSockOpt(
  services: SocketOpServices,
  lane: AttachedLane,
  level: number,
  optname: number,
  payload: Uint8Array,
): Promise<ReplySpec> {
  return withClaim(services, lane, SlotAccess.SET_FLAGS, (claimed) => {
    return doneReply(claimed.endpoint.setOption(level, optname, payload));
  });
}

export function opShutdown(
  services: SocketOpServices,
  lane: AttachedLane,
  how: number,
): Promise<ReplySpec> {
  return withClaim(services, lane, SlotAccess.SHUTDOWN, (claimed) => {
    return doneReply(claimed.endpoint.shutdown(how));
  });
}
