// Value domains shared by the guest network bridge, its helper and the page-side sockets.
// No imports, so every party (guest worker, helper, page, service worker) can load it.

/** `PeerAddr.family` wire values. */
export const IpFamily = {
  V4: "IPv4",
  V6: "IPv6",
} as const;
export type IpFamily = (typeof IpFamily)[keyof typeof IpFamily];

/** Byte lengths of a binary IP address. */
export const IPV4_BYTES = 4;
export const IPV6_BYTES = 16;

/** `lookup` family option and result values; `Any` only appears as a request. */
export const LookupFamily = {
  Any: 0,
  V4: 4,
  V6: 6,
} as const;

/** Upper-case HTTP methods the bridge treats specially. */
export const HttpMethod = {
  Get: "GET",
  Head: "HEAD",
} as const;
export type HttpMethod = (typeof HttpMethod)[keyof typeof HttpMethod];

/** Kernel socket endpoint lifecycle; outbound and connect attempts reuse the connecting states. */
export const SocketState = {
  Unbound: "unbound",
  Bound: "bound",
  Listening: "listening",
  Connecting: "connecting",
  Connected: "connected",
  Closed: "closed",
} as const;
export type SocketState = (typeof SocketState)[keyof typeof SocketState];

/** Int32 cells of the private reply buffer one synchronous TCP host call waits on. */
export const TcpReplyCell = {
  Done: 0,
  Status: 1,
  Value: 2,
} as const;

/** Values of `TcpReplyCell.Done`. */
export const TcpReplyDone = {
  Pending: 0,
  Ready: 1,
} as const;

/** Why a parked socket operation resumed without its endpoint changing state. */
export const OpInterrupt = {
  Cancelled: "cancelled",
  Detached: "detached",
} as const;
export type OpInterrupt = (typeof OpInterrupt)[keyof typeof OpInterrupt];

/** What woke a connect or accept parked on a listener's backlog. */
export const BacklogOutcome = {
  Space: "space",
  Closed: "closed",
  Ebadf: "ebadf",
} as const;
export type BacklogOutcome = (typeof BacklogOutcome)[keyof typeof BacklogOutcome];
/** The outcomes a backlog queue itself produces; the endpoint adds `Ebadf` on descriptor close. */
export type BacklogWake = typeof BacklogOutcome.Space | typeof BacklogOutcome.Closed;
export type BacklogWait = BacklogOutcome | OpInterrupt;

/** What woke an operation parked on an endpoint's state. */
export const EndpointWake = {
  Changed: "changed",
  Timeout: "timeout",
  ...OpInterrupt,
} as const;
export type EndpointWake = (typeof EndpointWake)[keyof typeof EndpointWake];

/** How a nonblocking connect attempt ended; success is `SocketState.Connected`. */
export const ConnectOutcome = {
  Pending: "pending",
  Failed: "failed",
  Cancelled: "cancelled",
  Retired: "retired",
} as const;

/** `ConnectResult` and `SendResult` kinds besides the socket states and connect outcomes. */
export const SocketCallResult = {
  BacklogFull: "backlog-full",
  Sent: "sent",
  Again: "again",
  Error: "error",
} as const;

/** Transport states of a page-owned outbound TCP socket past `SocketState.Connecting`. */
export const OutboundState = {
  Opening: "opening",
  Open: "open",
  Closing: "closing",
  Failed: "failed",
} as const;
