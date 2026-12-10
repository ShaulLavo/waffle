// UDP semantics of a DGRAM kernel socket over the virtual loopback: binding, the connected
// association, routing, source identity and the pending error a refused connected send leaves.
import {
  EADDRNOTAVAIL,
  EAFNOSUPPORT,
  ECONNREFUSED,
  EDESTADDRREQ,
  EINVAL,
  EMSGSIZE,
  ENETDOWN,
  ENETUNREACH,
  EPIPE,
} from "../../core/control/errno.js";
import { acceptedAddress, isIpv4MappedAddress, loopbackAddress, tcpAddress } from "./address.js";
import type { DatagramPort, DatagramReceiver } from "./datagram-port.js";
import type {
  KernelSocketAddr,
  KernelSocketReadiness,
  KernelSocketState,
  NetDomainValue,
} from "./endpoints.js";
import type { NetNamespace } from "./namespace.js";
import { IpFamily, SocketState } from "./net-constants.js";
import type { PeerAddr } from "./protocol.js";
import {
  NET_DATAGRAM_MAX,
  NET_DOMAIN_INET4,
  NET_DOMAIN_INET6,
  NET_DOMAIN_UNIX,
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

type Host = Omit<PeerAddr, "port">;

/** Where a datagram goes: the destination port, its traffic family and the peer as the sender sees it. */
interface Route {
  readonly port: number;
  readonly traffic: IpFamily;
  readonly peer: PeerAddr;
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

function bindHost(domain: number, address: string): Host | undefined {
  const host = tcpAddress(address);
  if (!host) return undefined;
  if (domain === NET_DOMAIN_INET4 && (host.family !== IpFamily.V4 || address.includes(":")))
    return undefined;
  if (domain === NET_DOMAIN_INET6 && host.family !== IpFamily.V6) return undefined;
  return host;
}

/** What a datagram socket needs from its descriptor: options, shutdown, the pending error and
 * the state and addresses `getsockname`/`getpeername` report. */
export interface DatagramHost {
  readonly domain: NetDomainValue;
  readonly state: KernelSocketState;
  readonly v6only: boolean;
  readonly rcvBuf: number;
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
export class DatagramSocket implements DatagramReceiver {
  private binding: DatagramPort | undefined;
  private association: Route | undefined;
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

  /** The namespace retired: queued records are gone and `down` holds from now on. */
  reset(): void {
    this.binding = undefined;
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
    const peer = this.association?.peer;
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

  private route(addr: KernelSocketAddr): Route | number {
    if (addr.domain !== this.endpoint.domain) return EAFNOSUPPORT;
    if (addr.domain === NET_DOMAIN_UNIX) return EAFNOSUPPORT;
    if (!Number.isInteger(addr.port) || addr.port < 1 || addr.port > 65535) return EINVAL;
    const v6 = addr.domain === NET_DOMAIN_INET6;
    if (v6 && this.endpoint.v6only && isIpv4MappedAddress(addr.address)) return ENETUNREACH;
    const host = tcpAddress(addr.address);
    // External destinations need datagram egress, which this runtime does not provide yet.
    if (!host) return ENETUNREACH;
    const traffic = host.address === "::" || host.address === "::1" ? IpFamily.V6 : IpFamily.V4;
    if (v6 && traffic === IpFamily.V4 && this.binding?.local.address === "::1")
      return EADDRNOTAVAIL;
    const loopback = traffic === IpFamily.V6 ? "::1" : "127.0.0.1";
    const address = v6 && traffic === IpFamily.V4 ? MAPPED_LOOPBACK : loopback;
    const family = v6 ? IpFamily.V6 : IpFamily.V4;
    return { port: addr.port, traffic, peer: { address, family, port: addr.port } };
  }

  /** Set the default peer and filter receives to it. Needs no listener. */
  connect(addr: KernelSocketAddr): number {
    const route = this.route(addr);
    if (typeof route === "number") return route;
    const bound = this.autobind();
    if (bound !== 0) return bound;
    this.association = route;
    // On loopback the source address is the destination address.
    const local = { ...route.peer, port: this.binding!.local.port };
    this.endpoint.publishAddresses(
      SocketState.Connected,
      kernelAddress(this.endpoint.domain, local),
      kernelAddress(this.endpoint.domain, route.peer),
    );
    this.endpoint.notifyChange();
    return 0;
  }

  /** `connect(AF_UNSPEC)`: dissolve the association and keep the bound port. */
  disconnect(): number {
    this.association = undefined;
    const local = this.binding?.local;
    const address = local && kernelAddress(this.endpoint.domain, local);
    const state = address ? SocketState.Bound : SocketState.Unbound;
    this.endpoint.publishAddresses(state, address, undefined);
    this.endpoint.notifyChange();
    return 0;
  }

  /**
   * Send one datagram to `to`, or to the association. Loopback delivery never blocks: a full
   * receiver drops the record. A connected send nobody receives leaves `ECONNREFUSED` pending.
   */
  send(bytes: Uint8Array, to: KernelSocketAddr | undefined): number {
    if (this.endpoint.shutWr) return EPIPE;
    const route = to ? this.route(to) : this.association;
    if (route === undefined) return EDESTADDRREQ;
    if (typeof route === "number") return route;
    if (bytes.byteLength > PAYLOAD_MAX[route.traffic]) return EMSGSIZE;
    const bound = this.autobind();
    if (bound !== 0) return bound;
    const target = this.namespace.datagramTo(route.port);
    const delivered = target?.deliver(route.traffic, this.binding!.local.port, bytes);
    if (delivered === undefined && this.isAssociation(route)) {
      this.endpoint.setSoError(ECONNREFUSED);
      this.endpoint.notifyChange();
    }
    return 0;
  }

  /** Whether `route` reaches the connected peer, however the destination was spelled. */
  private isAssociation(route: Route): boolean {
    const peer = this.association?.peer;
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
      writable: true,
      hangup: this.endpoint.shutRd && this.endpoint.shutWr,
      error,
    };
  }

  close(): void {
    const binding = this.binding;
    this.binding = undefined;
    this.association = undefined;
    this.unwatch();
    binding?.close();
  }
}
