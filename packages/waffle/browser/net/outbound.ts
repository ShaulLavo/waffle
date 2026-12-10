import {
  EACCES,
  ECONNREFUSED,
  ECONNRESET,
  EHOSTUNREACH,
  ENETUNREACH,
  ETIMEDOUT,
} from "../../core/control/errno.js";
import { objectFreeze } from "../../proc/intrinsics/core.js";
import type { PeerAddr } from "./protocol.js";

export interface NetOutboundTarget {
  /** Guest-supplied hostname or non-loopback IP literal, unresolved. */
  readonly host: string;
  /** Destination port, 1 through 65535. */
  readonly port: number;
  /**
   * For a guest `connect` to a numeric `host`: up to two names, the most recent first, whose
   * live DNS answers through the kernel forwarder gave this process's egress record `host`.
   * They are candidates for the connector's own authorization, never another target.
   */
  readonly names?: readonly string[];
}

export interface NetOutboundStream {
  /** EOF is the peer's FIN. Errors reset the connection. Supply bounded, pull-driven chunks. */
  readonly readable: ReadableStream<Uint8Array>;
  /** close() sends our FIN after queued bytes; abort() resets the connection. */
  readonly writable: WritableStream<Uint8Array>;
  /** Actual remote endpoint chosen by the connector. */
  readonly remote: PeerAddr;
}

/** Page-owned capability. Honor abort during opening and after open to release underlying I/O. */
export type NetConnect = (
  target: NetOutboundTarget,
  signal: AbortSignal,
) => Promise<NetOutboundStream>;

/**
 * Page-owned DNS exchange: one DNS wire query in, the DNS wire response out, as a DoH
 * (`application/dns-message`) exchange. The response must answer the query's transaction ID and
 * question. Honor `signal`: Waffle aborts it at its deadline, when the asking socket closes and
 * at runtime disposal.
 */
export type NetResolve = (query: Uint8Array, signal: AbortSignal) => Promise<Uint8Array>;

/** Numeric destination of one outbound datagram. */
export interface NetDatagramTarget {
  /** The peer's IP literal. */
  readonly host: string;
  readonly port: number;
  /**
   * Up to two names, the most recent first, whose live DNS answers through the kernel forwarder
   * gave this process's egress record `host`, as `NetOutboundTarget.names`.
   */
  readonly names?: readonly string[];
}

/** One outbound UDP association: datagrams to many peers, replies only from those peers. */
export interface NetDatagramAssociation {
  /** False when the carrier is over its buffered threshold; wait for `writable()`. */
  trySend(target: NetDatagramTarget, bytes: Uint8Array): boolean;
  /** Settles when send capacity returns or the association closes. */
  writable(): Promise<void>;
  /** Hands each received datagram over synchronously. */
  onDatagram(handler: (from: PeerAddr, bytes: Uint8Array) => void): void;
  /** Settles with the failure that closed the association, or undefined on a clean close. */
  readonly closed: Promise<NetConnectError | undefined>;
  close(): void;
}

/**
 * Page-owned UDP egress capability. Honor abort during opening; Waffle closes an association
 * that opens after the abort.
 */
export interface NetDatagramEgress {
  open(family: 4 | 6, signal: AbortSignal): Promise<NetDatagramAssociation>;
}

/**
 * A process's outbound authority. The page supplies it at launch; Waffle copies it once, keeps it
 * on the page, and never passes it to a guest Worker.
 */
export interface NetworkEgress {
  /** Outbound TCP connector for non-loopback `connect`. */
  readonly connect?: NetConnect;
  /** Outbound UDP egress for datagrams to non-loopback peers. */
  readonly datagram?: NetDatagramEgress;
  /** DNS exchange for queries the process sends to the kernel forwarder at 127.0.0.1:53. */
  readonly resolve?: NetResolve;
}

/** A frozen copy of `egress`, each capability read once. */
export function snapshotEgress(egress: NetworkEgress): NetworkEgress {
  const { connect, datagram, resolve } = egress;
  if (connect !== undefined && typeof connect !== "function")
    throw new TypeError("Network connect policy must be a function");
  if (resolve !== undefined && typeof resolve !== "function")
    throw new TypeError("Network resolve policy must be a function");
  return objectFreeze({
    ...(connect === undefined ? {} : { connect }),
    ...(datagram === undefined ? {} : { datagram }),
    ...(resolve === undefined ? {} : { resolve }),
  });
}

export type NetConnectErrorCode =
  | "EACCES"
  | "ECONNREFUSED"
  | "ENOTFOUND"
  | "ETIMEDOUT"
  | "EHOSTUNREACH"
  | "ENETUNREACH"
  | "ECONNRESET";

export class NetConnectError extends Error {
  readonly code: NetConnectErrorCode;

  constructor(code: NetConnectErrorCode, message: string) {
    super(message);
    this.name = "NetConnectError";
    this.code = code;
  }
}

/** Guest errno of each failure code. A name the guest has no errno for is a reset. */
const NET_ERROR_ERRNO: Readonly<Record<NetConnectErrorCode, number>> = {
  EACCES,
  ECONNREFUSED,
  ENOTFOUND: ECONNRESET,
  ETIMEDOUT,
  EHOSTUNREACH,
  ENETUNREACH,
  ECONNRESET,
};

/** Guest errno for an outbound failure code; anything unrecognized is a reset. */
export function netErrorErrno(code: string | undefined): number {
  if (code === undefined || !Object.hasOwn(NET_ERROR_ERRNO, code)) return ECONNRESET;
  return NET_ERROR_ERRNO[code as NetConnectErrorCode];
}
