/** WASI Preview 1 `riflags` of `sock_recv`. */
export const Riflags = {
  RECV_PEEK: 1,
  RECV_WAITALL: 2,
} as const;

/** WASI Preview 1 `roflags` of `sock_recv`. */
export const Roflags = {
  NONE: 0,
  RECV_DATA_TRUNCATED: 1,
} as const;

/** Bytes a `sock_recv` copied, and whether the datagram it took was longer. */
export interface StreamReceive {
  readonly count: number;
  readonly truncated: boolean;
}
