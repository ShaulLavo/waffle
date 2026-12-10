// UDP semantics of a DGRAM kernel socket: binding, the connected peer, routing to the virtual
// loopback or through the caller's datagram egress, source identity and pending errors.
import {
  EACCES,
  EADDRNOTAVAIL,
  EAFNOSUPPORT,
  EAGAIN,
  ECONNREFUSED,
  EDESTADDRREQ,
  EINVAL,
  EMSGSIZE,
  ENETDOWN,
  ENETUNREACH,
  EPIPE,
} from "../../core/control/errno.js";
import { acceptedAddress, isIpv4MappedAddress, loopbackAddress, tcpAddress } from "./address.js";
import { DatagramEgressLink, EgressFamily, type EgressLinkHost } from "./datagram-egress.js";
import type { DatagramPort, DatagramReceiver } from "./datagram-port.js";
import type {
  KernelSocketAddr,
  KernelSocketReadiness,
  KernelSocketState,
  NetDomainValue,
} from "./endpoints.js";
import type { NetNamespace } from "./namespace.js";
import { IpFamily, SocketState } from "./net-constants.js";
import type { NetDatagramTarget, NetworkEgress } from "./outbound.js";
import type { PeerAddr } from "./protocol.js";
import {
  NET_DATAGRAM_MAX,
  NET_DOMAIN_INET4,
  NET_DOMAIN_INET6,
  NET_DOMAIN_UNIX,
  formatIpv6Bytes,
  parseIpv4Bytes,
  parseIpv6Bytes,
} from "./socket-lane-layout.js";

/** IPv4's 65,535-byte limit counts its own 20-byte header; IPv6's payload limit does not. */
const IPV4_HEADER = 20;
/** Largest UDP payload per traffic family. */
const PAYLOAD_MAX = {
  [IpFamily.V4]: NET_DATAGRAM_MAX - IPV4_HEADER,
  [IpFamily.V6]: NET_DATAGRAM_MAX,
} as const;
/** Default `SO_RCVBUF` and `SO_SNDBUF` of a datagram socket (Linux `net.core.rmem_default`). */
export const DATAGRAM_BUFFER = 212_992;
const MAPPED_LOOPBACK = "::ffff:127.0.0.1";
const MAPPED_PREFIX = "::ffff:";
const PORT_MAX = 65535;

type Host = Omit<PeerAddr, "port">;

/**
 * Where a datagram goes: the destination port, its traffic family and the peer as the sender sees
 * it, plus the egress target when the peer is outside the virtual loopback.
 */
/** Where one send goes: resolved once per call by `destination`, then fixed across retries. */
export interface DatagramDestination {
  readonly port: number;
  readonly traffic: IpFamily;
  readonly peer: PeerAddr;
  readonly external?: NetDatagramTarget;
}

/** One received datagram: the copied bytes, the full length and the source. */
export interface ReceivedDatagram {
  readonly bytes: Uint8Array;
  readonly length: number;
  readonly source: KernelSocketAddr;
}

function wildcard(domain: number): Host {
  if (domain === NET_DOMAIN_INET4) return { address: "0.0.0.0", family: IpFamily.V4 };
  return { address: "::", family: IpFamily.V6 };
}

function kernelAddress(domain: number, addr: PeerAddr): KernelSocketAddr {
  if (domain === NET_DOMAIN_INET4)
    return { domain: NET_DOMAIN_INET4, address: addr.address, port: addr.port };
  return { domain: NET_DOMAIN_INET6, address: addr.address, port: addr.port, scopeId: 0 };
}

/** The route to a peer outside the loopback, reached through datagram egress. */
function externalRoute(
  addr: Exclude<KernelSocketAddr, { readonly domain: 3 }>,
): DatagramDestination {
  const v6 = addr.domain === NET_DOMAIN_INET6;
  const traffic = v6 && !isIpv4MappedAddress(addr.address) ? IpFamily.V6 : IpFamily.V4;
  const family = v6 ? IpFamily.V6 : IpFamily.V4;
  return {
    port: addr.port,
    traffic,
    peer: { address: addr.address, family, port: addr.port },
    external: { host: addr.address, port: addr.port },
  };
}

/**
 * An egress source as a socket of `domain` sees it, in the canonical form its peer filter and
 * `recvfrom` use: IPv4 traffic is v4-mapped on an IPv6 socket. Undefined to drop it.
 */
function seenFrom(domain: number, v6only: boolean, from: PeerAddr): PeerAddr | undefined {
  const port = from.port;
  if (!Number.isInteger(port) || port < 1 || port > PORT_MAX) return undefined;
  const v4 = parseIpv4Bytes(from.address);
  if (domain === NET_DOMAIN_INET4) {
    return v4 ? { address: v4.join("."), family: IpFamily.V4, port } : undefined;
  }
  if (v4) {
    if (v6only) return undefined;
    return { address: `${MAPPED_PREFIX}${v4.join(".")}`, family: IpFamily.V6, port };
  }
  const v6 = parseIpv6Bytes(from.address);
  if (!v6) return undefined;
  const address = formatIpv6Bytes(v6);
  if (v6only && isIpv4MappedAddress(address)) return undefined;
  return { address, family: IpFamily.V6, port };
}

function bindHost(domain: number, address: string): Host | undefined {
  const host = tcpAddress(address);
  if (!host) return undefined;
  if (domain === NET_DOMAIN_INET4 && (host.family !== IpFamily.V4 || address.includes(":")))
    return undefined;
  if (domain === NET_DOMAIN_INET6 && host.family !== IpFamily.V6) return undefined;
  return host;
}

/** What decides a socket's routes: its domain, `IPV6_V6ONLY` and the address it is bound to. */
interface RouteContext {
  readonly domain: number;
  readonly v6only: boolean;
  readonly bound: string | undefined;
}

/** Where a socket sends to `addr`, or the errno a send or `connect` fails with. */
function routeFrom(socket: RouteContext, addr: KernelSocketAddr): DatagramDestination | number {
  if (addr.domain !== socket.domain) return EAFNOSUPPORT;
  if (addr.domain === NET_DOMAIN_UNIX) return EAFNOSUPPORT;
  if (!Number.isInteger(addr.port) || addr.port < 1 || addr.port > 65535) return EINVAL;
  const v6 = addr.domain === NET_DOMAIN_INET6;
  if (v6 && socket.v6only && isIpv4MappedAddress(addr.address)) return ENETUNREACH;
  const host = tcpAddress(addr.address);
  if (!host) return externalRoute(addr);
  const traffic = host.address === "::" || host.address === "::1" ? IpFamily.V6 : IpFamily.V4;
  if (v6 && traffic === IpFamily.V4 && socket.bound === "::1") return EADDRNOTAVAIL;
  const loopback = traffic === IpFamily.V6 ? "::1" : "127.0.0.1";
  const address = v6 && traffic === IpFamily.V4 ? MAPPED_LOOPBACK : loopback;
  const family = v6 ? IpFamily.V6 : IpFamily.V4;
  return { port: addr.port, traffic, peer: { address, family, port: addr.port } };
}

/** `connect` refuses an external peer without the caller's datagram egress. */
function unreachable(route: DatagramDestination, egress: NetworkEgress | undefined): boolean {
  return route.external !== undefined && !egress?.datagram;
}

/**
 * The local address a socket of `domain` reports once connected along `route`. On loopback the
 * source address is the destination address; egress has no interface address, so an external peer
 * leaves the wildcard.
 */
function connectedSource(domain: number, route: DatagramDestination): Host {
  return route.external ? wildcard(domain) : route.peer;
}

/**
 * The address `getsockname` reports after a new UDP socket of `family` connects to `address`,
 * as bytes, or undefined when that `connect` fails. Name lookup orders its answers by it, as
 * musl's `getaddrinfo` does with a real socket.
 */
export function newSocketSource(
  family: IpFamily,
  address: string,
  egress: NetworkEgress | undefined,
): Uint8Array | undefined {
  const v4 = family === IpFamily.V4;
  const domain = v4 ? NET_DOMAIN_INET4 : NET_DOMAIN_INET6;
  const addr: KernelSocketAddr = v4
    ? { domain: NET_DOMAIN_INET4, address, port: PORT_MAX }
    : { domain: NET_DOMAIN_INET6, address, port: PORT_MAX, scopeId: 0 };
  // A new socket is unbound, with `IPV6_V6ONLY` off.
  const route = routeFrom({ domain, v6only: false, bound: undefined }, addr);
  if (typeof route === "number" || unreachable(route, egress)) return undefined;
  const local = connectedSource(domain, route).address;
  return v4 ? parseIpv4Bytes(local) : parseIpv6Bytes(local);
}

/** What a datagram socket needs from its descriptor: options, shutdown, the pending error and
 * the state and addresses `getsockname`/`getpeername` report. */
export interface DatagramHost {
  readonly domain: NetDomainValue;
  readonly state: KernelSocketState;
  readonly v6only: boolean;
  readonly rcvBuf: number;
  readonly sndBuf: number;
  readonly shutRd: boolean;
  readonly shutWr: boolean;
  setSoError(errno: number): void;
  peekSoError(): number;
  notifyChange(): void;
  publishAddresses(
    state: KernelSocketState,
    local: KernelSocketAddr | undefined,
    peer: KernelSocketAddr | undefined,
  ): void;
}

/** The datagram state of one DGRAM endpoint; the endpoint keeps options and the pending error. */
export class DatagramSocket implements DatagramReceiver, EgressLinkHost {
  private binding: DatagramPort | undefined;
  /** The default peer `connect` set; receives are filtered to it. */
  private connected: DatagramDestination | undefined;
  /** The outbound association to external peers, opened by the first external send. */
  private link: DatagramEgressLink | undefined;
  private readonly unwatch: () => void;

  constructor(
    private readonly endpoint: DatagramHost,
    private readonly namespace: NetNamespace,
  ) {
    this.unwatch = namespace.watchRetire(this);
  }

  readable(): void {
    this.endpoint.notifyChange();
  }

  get sndBuf(): number {
    return this.endpoint.sndBuf;
  }

  /** Whether `SO_SNDBUF` growing from `previous` gives a parked or polling sender usable room. */
  sendRoomGrew(previous: number): boolean {
    return this.link?.grewFrom(previous) ?? false;
  }

  received(from: PeerAddr, bytes: Uint8Array): void {
    const binding = this.binding;
    const source = binding && seenFrom(this.endpoint.domain, this.endpoint.v6only, from);
    if (!source) return;
    const peer = this.connected?.peer;
    if (peer && (peer.address !== source.address || peer.port !== source.port)) return;
    binding.queue(source, bytes);
  }

  drained(): void {
    this.endpoint.notifyChange();
  }

  ended(link: DatagramEgressLink, errno: number): void {
    if (this.link !== link) return;
    this.link = undefined;
    this.endpoint.setSoError(errno);
    this.endpoint.notifyChange();
  }

  /** The namespace retired: queued records are gone and `down` holds from now on. */
  reset(): void {
    this.binding = undefined;
    this.releaseLink();
    this.endpoint.setSoError(ENETDOWN);
    this.endpoint.notifyChange();
  }

  /** The namespace's module failed. Terminal, and independent of the one-shot `SO_ERROR`. */
  get down(): boolean {
    return this.namespace.failed() !== undefined;
  }

  /** The source this socket sees for traffic of `family` from `port`, or undefined to refuse it. */
  sourceFor(family: IpFamily, port: number): PeerAddr | undefined {
    const local = this.binding?.local;
    if (!local || (this.endpoint.v6only && family === IpFamily.V4)) return undefined;
    const seen = acceptedAddress(local, loopbackAddress({ address: "", family }));
    if (!seen) return undefined;
    const peer = this.connected?.peer;
    if (peer && (peer.address !== seen.address || peer.port !== port)) return undefined;
    return { ...seen, port };
  }

  bind(addr: KernelSocketAddr): number {
    if (this.endpoint.state !== SocketState.Unbound || addr.domain === NET_DOMAIN_UNIX)
      return EINVAL;
    const host = bindHost(this.endpoint.domain, addr.address);
    if (!host) return EADDRNOTAVAIL;
    return this.bindTo(host, addr.port);
  }

  private bindTo(host: Host, port: number): number {
    const bound = this.namespace.bindDatagram(host, port, this);
    if (typeof bound === "number") return bound;
    this.binding = bound;
    bound.limit(this.endpoint.rcvBuf);
    const local = kernelAddress(this.endpoint.domain, bound.local);
    this.endpoint.publishAddresses(SocketState.Bound, local, undefined);
    return 0;
  }

  /** The first send or connect of an unbound socket binds the wildcard to an ephemeral port. */
  private autobind(): number {
    if (this.binding) return 0;
    return this.bindTo(wildcard(this.endpoint.domain), 0);
  }

  /** Receive buffer changed: the module enforces it for records not yet queued. */
  limit(bytes: number): void {
    this.binding?.limit(bytes);
  }

  private route(addr: KernelSocketAddr): DatagramDestination | number {
    const { domain, v6only } = this.endpoint;
    return routeFrom({ domain, v6only, bound: this.binding?.local.address }, addr);
  }

  /**
   * Set the default peer and filter receives to it. Needs no listener; an external peer needs
   * the caller's datagram egress, though nothing opens until the first send.
   */
  connect(addr: KernelSocketAddr, egress: NetworkEgress | undefined): number {
    const route = this.route(addr);
    if (typeof route === "number") return route;
    if (unreachable(route, egress)) return ENETUNREACH;
    const bound = this.autobind();
    if (bound !== 0) return bound;
    this.connected = route;
    const local = {
      ...connectedSource(this.endpoint.domain, route),
      port: this.binding!.local.port,
    };
    this.endpoint.publishAddresses(
      SocketState.Connected,
      kernelAddress(this.endpoint.domain, local),
      kernelAddress(this.endpoint.domain, route.peer),
    );
    this.endpoint.notifyChange();
    return 0;
  }

  /** `connect(AF_UNSPEC)`: drop the default peer; the bound port and any egress association stay. */
  disconnect(): number {
    this.connected = undefined;
    const local = this.binding?.local;
    const address = local && kernelAddress(this.endpoint.domain, local);
    const state = address ? SocketState.Bound : SocketState.Unbound;
    this.endpoint.publishAddresses(state, address, undefined);
    this.endpoint.notifyChange();
    return 0;
  }

  /**
   * Where a send to `to`, or to the connected peer, goes. A send resolves it once, at call time,
   * so a send parked on a full egress queue still goes where it was addressed after a reconnect,
   * as Linux's `udp_sendmsg` takes the connected address before it can block for buffer space.
   */
  destination(to: KernelSocketAddr | undefined): DatagramDestination | number {
    if (to) return this.route(to);
    return this.connected ?? EDESTADDRREQ;
  }

  /**
   * Send one datagram to `route`. Loopback delivery never blocks: a full receiver drops the
   * record. A connected send nobody receives leaves `ECONNREFUSED` pending. An external send
   * commits to the association `egress` opened, or returns `EAGAIN` while its committed
   * datagrams fill `SO_SNDBUF` or the record bound.
   */
  send(bytes: Uint8Array, route: DatagramDestination, egress: NetworkEgress | undefined): number {
    if (this.endpoint.shutWr) return EPIPE;
    if (bytes.byteLength > PAYLOAD_MAX[route.traffic]) return EMSGSIZE;
    if (route.external) return this.sendExternal(this.named(route.external, egress), bytes, egress);
    const bound = this.autobind();
    if (bound !== 0) return bound;
    const binding = this.binding!;
    const target = this.namespace.datagramTo(route.port);
    const delivered = target?.deliver(route.traffic, binding.local.port, bytes, binding, egress);
    if (delivered === undefined && this.isConnectedPeer(route)) {
      this.endpoint.setSoError(ECONNREFUSED);
      this.endpoint.notifyChange();
    }
    return 0;
  }

  /**
   * `target` with the names whose answers gave `egress` its address, read as the datagram
   * commits; the egress authorizes with them, and they never redirect it.
   */
  private named(target: NetDatagramTarget, egress: NetworkEgress | undefined): NetDatagramTarget {
    const names = this.namespace.nameHints.names(egress, target.host);
    return names?.length ? { host: target.host, port: target.port, names } : target;
  }

  /**
   * The association belongs to the egress record that opened it: a process holding another
   * record gets `EACCES`, even through an inherited descriptor.
   */
  private sendExternal(
    target: NetDatagramTarget,
    bytes: Uint8Array,
    egress: NetworkEgress | undefined,
  ): number {
    const link = this.link;
    if (!link) return this.openLink(target, bytes, egress);
    if (link.record !== egress) return EACCES;
    return link.commit(target, bytes) ? 0 : EAGAIN;
  }

  /**
   * The first external send: install the link and commit its datagram, then ask the page. An
   * open that fails, even synchronously, finds the link installed and reports through `ended`.
   */
  private openLink(
    target: NetDatagramTarget,
    bytes: Uint8Array,
    egress: NetworkEgress | undefined,
  ): number {
    const datagram = egress?.datagram;
    if (!egress || !datagram) return ENETUNREACH;
    const bound = this.autobind();
    if (bound !== 0) return bound;
    const family = this.endpoint.domain === NET_DOMAIN_INET4 ? EgressFamily.V4 : EgressFamily.V6;
    const link = new DatagramEgressLink(egress, family, this);
    this.link = link;
    link.commit(target, bytes);
    link.open(datagram);
    return 0;
  }

  private releaseLink(): void {
    const link = this.link;
    this.link = undefined;
    link?.release();
  }

  /** Whether `route` reaches the connected peer, however the destination was spelled. */
  private isConnectedPeer(route: DatagramDestination): boolean {
    const peer = this.connected?.peer;
    if (!peer) return false;
    const to = route.peer;
    return peer.family === to.family && peer.address === to.address && peer.port === to.port;
  }

  /** Copy up to `cap` bytes of the oldest record; take it unless `peek`. */
  receive(cap: number, peek: boolean): ReceivedDatagram | undefined {
    const head = this.binding?.head();
    if (!head) return undefined;
    const bytes = this.binding!.take(Math.min(cap, head.length), !peek);
    return {
      bytes,
      length: head.length,
      source: kernelAddress(this.endpoint.domain, head.source),
    };
  }

  readiness(): KernelSocketReadiness {
    const error = this.endpoint.peekSoError() !== 0;
    const queued = this.binding?.head() !== undefined;
    return {
      readable: queued || error || this.endpoint.shutRd || this.down,
      writable: this.link?.room ?? true,
      hangup: this.endpoint.shutRd && this.endpoint.shutWr,
      error,
    };
  }

  close(): void {
    const binding = this.binding;
    this.binding = undefined;
    this.connected = undefined;
    this.releaseLink();
    this.unwatch();
    binding?.close();
  }
}
