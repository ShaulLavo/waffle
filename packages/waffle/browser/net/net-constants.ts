// Value domains shared by the guest network bridge, its helper and the page-side sockets.
// No imports, so every party (guest worker, helper, page, service worker) can load it.

/** `PeerAddr.family` wire values. */
export const IpFamily = {
  V4: "IPv4",
  V6: "IPv6",
} as const;
export type IpFamily = (typeof IpFamily)[keyof typeof IpFamily];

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
