// One DNS question through the relay's `POST /v1/dns` route (ADR 008). Loaded on the first resolve.
import { cancellable } from "./tcp-async.js";
import { RelayConnectError, type ConnectErrorCode, type RelayFetch } from "./tcp-protocol.js";

export const DNS_MESSAGE = "application/dns-message";
/** The largest query the relay accepts. */
export const MAX_QUERY_BYTES = 4096;
/** The largest DNS message, and so the largest reply the client reads. */
export const MAX_REPLY_BYTES = 65535;
const DNS_HEADER_BYTES = 12;
const HTTP_OK = 200;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_UNAVAILABLE = 503;
const refusals = new Map<number, ConnectErrorCode>([
  [HTTP_UNAUTHORIZED, "EACCES"],
  [HTTP_FORBIDDEN, "EACCES"],
  [HTTP_TOO_MANY_REQUESTS, "ECONNREFUSED"],
  [HTTP_UNAVAILABLE, "ENETUNREACH"],
]);

export interface DnsExchange {
  readonly endpoint: string;
  readonly token: string;
  readonly query: Uint8Array;
  readonly fetch: RelayFetch;
  readonly signal: AbortSignal;
}

/** Sends one query and returns the relay's rebuilt reply. The token travels only in a header. */
export async function exchangeDns(exchange: DnsExchange): Promise<Uint8Array> {
  // Called unbound: a browser's own fetch throws "Illegal invocation" when called as a method of
  // any object but the window.
  const { query, signal, fetch } = exchange;
  if (query.byteLength < DNS_HEADER_BYTES || query.byteLength > MAX_QUERY_BYTES)
    throw new RelayConnectError("ECONNRESET");
  const response = await cancellable(
    fetch(`${exchange.endpoint}v1/dns`, {
      method: "POST",
      headers: { authorization: `Bearer ${exchange.token}`, "content-type": DNS_MESSAGE },
      // A copy: the caller may reuse its buffer, and fetch refuses shared memory.
      body: query.slice(),
      signal,
      cache: "no-store",
      redirect: "error",
      credentials: "omit",
    }),
    signal,
  );
  const refused = response.status !== HTTP_OK;
  const typed = response.headers.get("content-type")?.toLowerCase() === DNS_MESSAGE;
  if (refused || !typed) {
    void response.body?.cancel().catch(() => {});
    throw new RelayConnectError(refusals.get(response.status) ?? "ECONNRESET");
  }
  return readReply(response, signal);
}

async function readReply(response: Response, signal: AbortSignal): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) throw new RelayConnectError("ECONNRESET");
  const reply = new Uint8Array(MAX_REPLY_BYTES);
  let length = 0;
  try {
    for (;;) {
      const next = await cancellable(reader.read(), signal);
      if (next.done) break;
      if (length + next.value.byteLength > MAX_REPLY_BYTES) throw new RelayConnectError("ECONNRESET");
      reply.set(next.value, length);
      length += next.value.byteLength;
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  }
  if (length < DNS_HEADER_BYTES) throw new RelayConnectError("ECONNRESET");
  return reply.slice(0, length);
}
