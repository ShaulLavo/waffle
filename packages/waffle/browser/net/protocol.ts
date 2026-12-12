// Shared definitions for the networking bridge between the bun worker (guest side, NetHost) and the
// helper that does the real I/O (NetHelper: the page in the browser, a Bun worker in scripts/run.ts).
//
//   bun worker ──postMessage(NetRequest)──▶ helper      requests: fetch, close, ack, listen, write
//   bun worker ◀──SharedArrayBuffer ring──── helper      events: head, data, end, error, conn
//
// The bun worker is blocked inside synchronous wasm calls, so it can never receive a message event
// while it runs: everything flowing towards it goes through the ring (see ring.ts), and `poll` sleeps
// on the ring with Atomics.wait. Sending works fine from a blocked thread, so requests use postMessage.

import { objectFreeze } from "../../proc/intrinsics/core.js"
import type { NetLookupOptions } from "./address.js"
import type { IpFamily } from "./net-constants.js"

/** Results of the bun_wasm host functions (docs/host-abi.md). */
export const OK = 0
/** The helper accepted an outbound connect and will publish Open or Error later. */
export const TCP_PENDING = 1
export const ERROR = -1
export const AGAIN = -2
export const BADF = -3
export const UNSUPPORTED = -4

/** Request type of a fetch, also the kind of its host-side handle. */
export const FETCH = "fetch"

/** The `type` of every request the bun worker posts to the helper (fetch is `FETCH`). */
export const NetRequestType = objectFreeze({
  LOOKUP: "lookup",
  TCP_READ: "tcp-read",
  TCP_ACCEPT: "tcp-accept",
  SHUTDOWN: "shutdown",
  ACK: "ack",
  CLOSE: "close",
  LISTEN: "listen",
  WRITE: "write",
  TCP_LISTEN: "tcp-listen",
  TCP_CONNECT: "tcp-connect",
  TCP_WRITE: "tcp-write",
  TCP_READY: "tcp-ready",
  UNIX_LISTEN: "unix-listen",
  UNIX_CONNECT: "unix-connect",
  UNIX_CLOSE: "unix-close",
  UNIX_SHUTDOWN_READ: "unix-shutdown-read",
} as const)

/** Event kinds in the ring. */
export const Kind = {
  /** Fetch response head (JSON FetchHead). */
  Head: 1,
  /** Body bytes, connection bytes, or a fragment before a lookup head/error. */
  Data: 2,
  /** End of the body / peer closed its side. */
  End: 3,
  /** Failure (JSON NetError). For a fetch before its head: the fetch rejects. */
  Error: 4,
  /** New connection on a listener; the record's handle is the listener, payload JSON NewConn. */
  Conn: 5,
  /** Atomic file replacement from the editor: JSON {path,length}, zero or more byte chunks, end. */
  FileStart: 6,
  FileData: 7,
  FileEnd: 8,
  /** A file already changed in the shared filesystem: JSON {path}. Wake only; never replace bytes. */
  FileChanged: 9,
  /** The peer consumed bytes after the connection hit its write limit. */
  Writable: 10,
  /** Lookup result head (JSON RuntimeNetworkLookupResult[]). */
  LookupHead: 11,
  /** Outbound connector stream opened (JSON { local, peer }). */
  Open: 12,
} as const
export type Kind = (typeof Kind)[keyof typeof Kind]

/** Fetch Data records are already content-decoded; Content-Encoding describes the wire body.
 * Consumers must not decode again from the header. No bodyEncoding marker is emitted. */
export interface FetchHead {
  status: number
  statusText: string
  url: string
  redirected: boolean
  headers: [string, string][]
}

export interface NetError {
  name: string
  message: string
  code?: string
  syscall?: string
  hostname?: string
  address?: string
  port?: number
}

export interface PeerAddr {
  address: string
  port: number
  family: IpFamily
}

/** The guest is the sole writer. SHUT_RD can return credit forever without reading again. */
export const READ_COUNT_BYTES = Int32Array.BYTES_PER_ELEMENT
export const READ_DISCARDED = -1
const READ_COUNT_MASK = 0x7fff_ffff

/** Until the first discard, the 1 MiB receive window bounds the gap across any wrap. */
export function advanceReadCount(count: number, bytes: number): number {
  return (count + bytes) & READ_COUNT_MASK
}

/** The `family` of a Unix socket address. */
export const UNIX_FAMILY = "Unix"

/** Pathname socket address. `null` is an unnamed endpoint (the client side of a connection). */
interface UnixAddr {
  family: typeof UNIX_FAMILY
  path: string | null
}

export type SocketAddr = PeerAddr | UnixAddr

export interface NewConn {
  conn: number
  peer: SocketAddr
  local: SocketAddr
}

/** unix-* replies use status OK or ERROR; on ERROR the value is a WASI errno. */
export type TcpCommand =
  | { type: typeof NetRequestType.TCP_LISTEN; id: number; port: number; host: string }
  | {
      type: typeof NetRequestType.TCP_CONNECT
      id: number
      port: number
      host: string
      /** A loopback connection's read count, `READ_COUNT_BYTES` long. */
      read?: SharedArrayBuffer
    }
  | {
      type: typeof NetRequestType.TCP_ACCEPT
      id: number
      listener: number
      /** Register the shared stream read count before the guest can read and exit. */
      read: SharedArrayBuffer
    }
  | { type: typeof NetRequestType.TCP_WRITE; id: number; data: Uint8Array }
  /** Descriptor-only readiness query; reply status is 1 when writable, 0 while blocked. */
  | { type: typeof NetRequestType.TCP_READY; id: number }
  | { type: typeof NetRequestType.UNIX_LISTEN; id: number; path: string; unlinkOnClose: boolean }
  | { type: typeof NetRequestType.UNIX_CONNECT; id: number; path: string; read: SharedArrayBuffer }
  | { type: typeof NetRequestType.UNIX_SHUTDOWN_READ; id: number }
  /** Acknowledged path-listener close: replies after the requested unlink settles. */
  | { type: typeof NetRequestType.UNIX_CLOSE; id: number }

export type TcpRequest = TcpCommand & { reply: SharedArrayBuffer }

export type NetRequest =
  | TcpRequest
  | {
      type: typeof NetRequestType.LOOKUP
      id: number
      hostname: string
      options: NetLookupOptions
    }
  | { type: typeof NetRequestType.TCP_READ; id: number; bytes: number }
  /** Standalone hosts only notify the listener to release backlog credit. */
  | { type: typeof NetRequestType.TCP_ACCEPT; id: number; listener: number }
  | { type: typeof NetRequestType.SHUTDOWN; id: number }
  | {
      type: typeof FETCH
      id: number
      method: string
      url: string
      headers: [string, string][]
      body: Uint8Array | null
      redirect: RequestRedirect
    }
  /** The guest consumed `bytes` of a fetch body: the helper may send that much more. */
  | { type: typeof NetRequestType.ACK; id: number; bytes: number }
  /** Cancel a lookup/fetch, stop a listener, or finish a connection. */
  | { type: typeof NetRequestType.CLOSE; id: number }
  | { type: typeof NetRequestType.LISTEN; id: number; port: number; host: string }
  /** Response bytes the guest wrote on a virtual connection. */
  | { type: typeof NetRequestType.WRITE; id: number; data: Uint8Array }

/**
 * Handles are unique per process. The guest side allocates fetch and listener handles from 1 up;
 * the helper allocates connection handles from CONN_BASE up, so neither has to ask the other.
 */
export const CONN_BASE = 0x4000_0000

/** Most body bytes the helper sends ahead of what the guest has read, per fetch. */
export const FETCH_WINDOW = 512 * 1024

/** Largest payload of one ring record; bigger chunks are split. */
export const MAX_RECORD = 64 * 1024
