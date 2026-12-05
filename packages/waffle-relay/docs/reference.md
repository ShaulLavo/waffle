# Relay configuration and limits

## Entry points

- `waffle-relay` exports `createRelayFetch`, `createRelayConnect`, their errors, and configuration types. It imports no Node server code.
- `waffle-relay/node` exports `createNodeRelayServer`. The same adapter runs on Node and Bun.
- `waffle-relay/node-webtransport` exports `createNodeWebTransportRelayServer`. It requires the two explicitly installed native peers and accepts the same HTTP/TCP options plus `tcp.webtransport`. The ordinary Node entry does not evaluate the native entry.
- `waffle-relay/worker` exports `createWorkerRelayHandler`. It uses the Worker's Fetch API.

The base `waffle` package has no relay dependency. Its lazy network helper reads validated, page-owned response metadata from `waffle/browser/net/transport`. Ordinary direct fetch responses keep their existing URL and redirect behavior. An upstream header or similarly named response property cannot supply transport metadata.

## Client

`createRelayFetch({ endpoint, credential, limits?, transport? })` returns `{ fetch, revoke, close }`. The endpoint must use HTTPS except for exact loopback HTTP hosts. It accepts `/` or `/v1/fetch`, with no URL credentials, query, or fragment. The bearer credential must contain 16 to 4096 printable ASCII characters.

The host must keep the credential out of guest state, headers, environment, logs, and error reports. Guest `Authorization` never authenticates the relay. `transport` is an optional trusted host transport, captured once, not a guest callback.

`fetch` accepts HTTP and HTTPS, seven ordinary HTTP methods, safe headers, and a raw body. Bodies may be bytes, text, Blob, URLSearchParams, or a byte stream. Replayable bodies retain their representation, so browsers need not support streaming uploads for Waffle's byte-array requests. FormData is rejected rather than buffered without a size bound. A body stream cannot be replayed across a preserving redirect. Manual mode returns the redirect without replaying the body or requiring a usable Location. Body-inferred content types follow the platform Request behavior unless the caller supplies an explicit content type.

Manual hops driven by one helper signal share a redirect count. The client also implements `follow` and `error` redirect modes. Every hop makes a fresh policy-checked server request. Cross-origin redirects drop caller credentials. Server credential profiles are selected independently by the new exact origin, so a profile never leaks to another origin.

Returned Fetch bodies contain decoded bytes. Transport metadata carries the target URL to Waffle's `FetchHead`. A directly inspected synthetic `Response.url` remains empty; it is not the relay endpoint and is not used as authenticated metadata.

## Server policy

Both adapters accept `credential`, `allowedOrigins`, `destinations`, `credentials`, and `limits`. `destinations` defaults to `{ mode: "fixed-origins", origins: [] }`, which denies every destination. Origins are exact HTTP origins, including port. Paths, queries, credentials, fragments, suffix matches, and wildcards are not origin policy syntax.

Node and Bun also accept `{ mode: "public-https" }`. Each hop resolves once, rejects empty or mixed public/private answer sets, and passes a selected numeric address directly to the socket connection. The original Host and TLS server name remain intact. TLS verification cannot be disabled. Public mode denies HTTP, loopback, link-local, private, carrier-grade NAT, multicast, documentation, IPv4-mapped IPv6, NAT64, and transition addresses. The IPv6 policy conservatively admits only global unicast outside its reserved ranges. Fixed mode may reach an exact operator-selected private origin; public mode never inherits that permission.

The Worker adapter rejects `public-https` synchronously. It has no connection-validated public-address connector. `global_fetch_strictly_public` changes own-zone routing; it is not peer-IP classification. The Worker cannot promise host-private-network reach or a global concurrency bound across isolates.

Credential profiles contain an exact `origin` and operator-owned `headers`. Guest cookies, authorization, proxy headers, authority, forwarding headers, connection-nominated headers, and relay metadata are stripped. Target cookies and relay-looking headers never reach the caller. Content length and encoding headers are removed because the returned body is decoded and streamed.

## Limits

Limits apply per hop and per capability or handler instance. The redirect budget belongs to the client/helper chain, not a cross-request server session. An authenticated operator can start another independent request.

| Limit                                  |    Default |
| -------------------------------------- | ---------: |
| Request body                           |      1 MiB |
| Decoded response body                  |     64 MiB |
| Target headers                         |     32 KiB |
| Percent-encoded protocol metadata      |     32 KiB |
| Redirects                              |         10 |
| Concurrent active exchanges            |         16 |
| Idle time, including stalled consumers | 30 seconds |

Streaming uses pull-driven readers with no eager output queue. Neither adapter base64-encodes bodies or aggregates response bodies. Node preserves socket backpressure and retains its connection until actual socket close. Worker Fetch and stream cancellation receipts are platform receipts, not proof that a remote server stopped executing.

`revoke(reason?)` fences new admissions synchronously and aborts active work. `close()` also joins late transport results, readers, and connection receipts. Caller abort reasons retain their identity. A failed cancellation remains redacted cleanup debt, and repeated `close()` calls reject instead of claiming settlement. A platform that never settles a transport promise keeps `close()` pending.

Target HTTP status codes remain target responses, including 401 and 403. Relay policy and authentication failures use bounded `RelayError.code` values before target headers arrive. An error after streamed headers may terminate the HTTP body; the client reports a redacted transport failure rather than inventing a target status or echoing an upstream error. There is no old-version protocol fallback.

The HTTP fetch relay remains HTTP-only. TCP is a separate opt-in capability described below. The Worker adapter has no TCP endpoints.

## TCP client

`createRelayConnect({ endpoint, getToken, carriers?, webSocket?, windowBytes?, connectTimeoutMs? })` returns `{ connect, carrier, revoke, close }`. It imports no Waffle outbound connector module. Its stream shape is structurally compatible with a page-owned connector.

`endpoint` is an HTTPS root URL without credentials, query or fragment. HTTP is accepted only for `localhost`, `127.0.0.1` and `[::1]`. `getToken` runs for every connect. Tokens never enter the URL or guest state. Both carrier implementations load dynamically on the first connection. The default order is `["webtransport", "websocket"]`. WebTransport selection includes authenticated discovery, a ready session and creation of a bidirectional stream. That carrier setup has a three-second deadline. An unavailable API, invalid hash, discovery failure, session failure, stream-creation failure or setup timeout can select one WebSocket attempt before the open header is submitted. If setup fails on a reused WebTransport session, that connect falls back without starting cooldown. The client takes the old session out of selection and lets its streams drain while the next connect opens a fresh session. One retired session can drain at a time. While that slot is occupied, another session with a failed allocation stays selectable. Only a failed probe on a session created for that connect can start the five-minute WebSocket preference. Submitting the open header hands the target dial to the relay. From then on only the client deadline below applies, so a target that takes longer than three seconds to accept still opens over WebTransport, and a target timeout reports `ETIMEDOUT`. A failure after header submission is final, even if no reply arrived: the client never sends a second header and never falls back to WebSocket for that connect. A later independent connect can establish a fresh session. No established byte stream is replayed.

Browsers supply Origin. Node and Bun pass `webSocket: createNodeWebSocket(origin)`, imported from `waffle-relay/node`. This adapter sets the exact page origin, disables compression and redirects, and caps messages at 64 KiB plus one type byte. A custom `webSocket` factory is a trusted host adapter, not guest input.

`connect({ host, port }, signal)` resolves after the successful open reply. The result contains `readable`, `writable`, `remote` and diagnostic `counters`. Reader EOF is the target's FIN. Writer close sends FIN without ending reads. Abort, carrier loss and revocation reset the connection. Reader cancellation normally resets too. After writer FIN, reader cancellation instead discards replies while preserving already-sent uploads until both FINs or the drain deadline. Established connections never reconnect. `revoke()` fences admission synchronously. `close()` also joins allocated carrier cleanup. A caller-aborted connection retains the caller's abort reason. Other failures use redacted `RelayConnectError.code` values.

The 15 second client deadline includes token retrieval, lazy loading, carrier setup and open. The signal remains attached after open. The client does not retain a failed carrier for a later attempt. A late token result cannot create a carrier after revocation. Native adapters request force termination within the cleanup budget. Browsers expose no force-terminate API. Unsettled cleanup rejects `close()` and remains tracked rather than claiming release. The caller owns queued `WritableStream` writes and must await each write rather than enqueue an unbounded series.

## TCP server policy

`createNodeRelayServer` accepts an optional `tcp` block. Without it, the TCP routes do not exist. With it, the server exposes `tcp.active`, per-connection `tcp.counters`, and `revoke()` beside the existing HTTP methods. Closing the server revokes both capabilities and joins target and carrier receipts. The HTTP fetch protocol and policy are unchanged.

`tcp.tokenSecret` is a string or byte array containing at least 32 bytes. It differs from the HTTP credential. `tcp.destinations` defaults to an empty list. Each entry is `{ host, port, connect?, allowMail? }`. There are no wildcards, ranges or public-forwarding modes.

All matching uses the same structured `{ host, port }` key. Names become lowercase ASCII through IDNA conversion, with one optional trailing dot removed. IPv6 literals are compressed. IPv4-mapped IPv6 keys become IPv4. Alternate IPv4 spellings, credentials, scopes, invalid labels and ambiguous authorities are rejected. The port is an integer from 1 to 65535.

Without an override, the server resolves all A and AAAA answers once per connection. Every answer must be globally routable. Empty resolution fails. Mixed global and private answers fail together. Mapped IPv6 DNS answers, loopback, private, tailnet, link-local, metadata, multicast and other special-use addresses fail. The target socket receives the selected numeric address directly and does not resolve again.

`connect` is an operator-only numeric override. It can reach private targets but cannot change which guest-visible key is allowed. The guest never selects an override. Ports 25, 465 and 587 in either the requested or override destination require `allowMail: true` at configuration load.

TCP requests require one canonical non-null Origin matching `allowedOrigins` exactly. Missing, duplicated, malformed or alternate spellings fail. Policy failures create no target socket. Origin and admission denials use an open-error reply followed by carrier close, without starting a target. The outer listener also bounds unauthenticated sockets. At most eight denied WebSocket handshakes wait for cleanup; excess denials close their transport immediately.

## TCP tokens and issuer

`waffle-relay/token` exports `mintRelayToken(secret, claims)`. Claims contain integer Unix-second `exp`, optional printable opaque `sub` of at most 128 characters, and optional `dst` with at most 128 structured destination keys. Scope can narrow the server allowlist, never widen it. Omitted scope still requires the server allowlist.

The format is `v1.<base64url(JSON claims)>.<base64url(HMAC-SHA256)>`. The MAC input is `waffle-relay-tcp-v1.` followed by the encoded payload. Verification uses WebCrypto's HMAC verification, not a string comparison. `now >= exp` rejects without grace. Expiry beyond 24 hours also fails. Invalid tokens return only `relay-auth`.

The optional issuer is `{ credential, ttlSeconds, destinations }`. Its credential differs from the TCP secret and is at least 32 bytes. Its explicit destination scope must be a subset of the relay allowlist. `POST /v1/tcp/token` requires that separate bearer credential and an allowed Origin. The JSON body is `{ sub, dst }`. Requested scope must be within the issuer scope. The issuer never authorizes a request merely because it arrived over a private network. It is absent in development mode.

## TCP protocol v1

`GET /v1/tcp` upgrades to one WebSocket per TCP stream. Its first message in each direction is UTF-8 JSON text, at most 8 KiB:

```json
{ "v": 1, "token": "<app-owned token>", "host": "db.example", "port": 5432, "window": 262144 }
```

The reply is `{ v: 1, ok: true, remote: { address, port, family }, window: 262144 }` or `{ v: 1, ok: false, code }`. The remote endpoint is the selected numeric target. A client sends no payload before success. A second header or data during opening is a protocol error. WebTransport uses the shared incremental decoder on the actual byte stream. Each open header has a two-byte big-endian length prefix. Prefix bytes and JSON can arrive in arbitrary fragments. Request-header rest rejects before target admission. The server observes and rejects additional input while opening, before its successful reply handoff. A client accepts merged success-header rest only after validating and installing its credit state. The WebSocket path continues to parse its first text message directly.

After open, binary messages begin with a type byte. `0` carries 1 to 65536 data bytes. `1` carries no payload and means FIN. `2` carries a nonzero big-endian u32 credit increment. Each header advertises its sender's receive window, an integer from 16384 through 262144. Each direction starts with the peer's window, which can differ from its own. Duplicate FIN, data after FIN, text after open, invalid types, malformed messages, excess credit and credit overruns close with 1008.

Both FINs and all acknowledged data are required for graceful close with 1000. Reset codes are 4001 for target reset, 4002 for idle timeout, 4003 for a relay limit, and 4004 for shutdown. Other abnormal closes are carrier loss. The five-second drain starts only after both logical FINs or guest full close. CREDIT remains valid after local FIN, so a slow reverse transfer can continue. Revoke and rotation inherit the caller's existing absolute deadline. The target uses `allowHalfOpen`, `TCP_NODELAY`, and keepalive after 60 seconds.

These two rules apply on both carriers:

- **Peer-FIN credit flush.** A receiver coalesces credit until a quarter of its window is pending. Once it has seen the peer's FIN and consumed every byte that arrived before it, it credits all consumed bytes not yet credited at once, whatever their amount. It may credit consumed bytes earlier. It never credits bytes it has not consumed, so bytes still queued keep holding the sender's credit until they are consumed. Without this flush, a final amount below the threshold would never be credited and graceful close could not complete.
- **Drain expiry.** If the drain deadline expires before graceful close, the server closes as a relay limit: 4003 on WebSocket, application code 3 on WebTransport. Its close log reason is `drain-expired`. This adds no wire code, and clients already map both codes. The TypeScript server in this package still reports drain expiry as a target reset (4001 or code 1). The native server follows the rule.

Before open, auth, origin and policy errors map to `EACCES`, limits and refusal to `ECONNREFUSED`, DNS failure to `ENOTFOUND`, connect timeout to `ETIMEDOUT`, and target unreachability to `EHOSTUNREACH`. Carrier loss before a reply maps to `ENETUNREACH`, except on WebTransport after the open header is handed off: the relay may already be dialing the target, so that loss maps to `ECONNRESET` and the connect is final. After open, resets map to `ECONNRESET`.

## TCP limits and diagnostics

| `tcp.limits` field         | Default |
| -------------------------- | ------: |
| `maxConnections`           |      64 |
| `maxConnectionsPerSubject` |      16 |
| `attemptsPerMinute`        |      30 |
| `maxSubjects`              |    4096 |
| `maxOpenBytes`             |    8192 |
| `headerTimeoutMs`          |    5000 |
| `connectTimeoutMs`         |   10000 |
| `idleTimeoutMs`            |  900000 |
| `windowBytes`              |  262144 |

The subject is `sub`, or a SHA-256 token hash when `sub` is absent. Rate accounting uses fixed one-minute windows. Inactive expired subjects are removed before admission. The bounded subject table rejects new subjects when full. Header and window limits may be lowered, not raised above protocol maxima. Client and server windows need not match. Each sender obeys the peer's mandatory advertised window. Idle timeout `0` disables that timer.

Server counters are `toTargetBytes`, `toClientBytes` and `readAheadBytes`. The first two count admitted bytes not yet consumed by their receiver. Target write completion returns upload credit. Actual client reads return download credit. A paused TCP read uses one fixed 64 KiB `onread` buffer, so read-ahead cannot grow with the stream's internal high-water mark. Client and server diagnostics include the monotonic payload totals `payloadHandedToCarrier`, `payloadReceived`, `consumerReleased`, `creditHandedToCarrier` and `creditApplied`. At a causal fixture barrier, sender outstanding equals receiver queued plus payload in flight, credit pending and credit in flight. Native write settlement does not return payload credit. `creditPending` is consumed minus credit handed. Receive credit uses received minus credit handed, not merely consumed.

Decoded payload uses a fixed receive-window byte store. `dataMetadataUpperBound` is five times outstanding payload for WebTransport and once for WebSocket, including one-byte frames. `creditMetadataUpperBound` is 25 bytes for handed control, with a separate at-most-five-byte pending slot. One encoded DATA slot is at most 65541 bytes. `encodedSlotBytes` and `writeInFlight` expose writer ownership. An ordinary reader validates one returned backing buffer against `8192 + 2 + 6 * receiveWindow + 32` before copying. Parser scratch is fixed. No per-frame object queue accumulates.

These counters exclude helper queues. The injected helper publishes at most 1 MiB of guest-unread bytes, with one separate unpublished staging chunk of at most 64 KiB. Its unsettled-write budget remains at most 1 MiB and can conservatively include a partially handed write. It is not added to sender outstanding as an exact byte identity. Terminal reset freezes the ledger. `discardedBytes` counts intentional full-close consumption; `failedReceiveBytes` records received payload left unsettled on reset.

`tcp.log` receives bounded structured events. The default writes JSON to stdout. Each admitted connection logs an open on success and exactly one terminal close after cleanup. Events include time, connection ID, subject, canonical requested destination, carrier, byte counts, duration and close reason. They contain no token, payload, issuer credential, raw error text or resolved override. Logger failures do not retain connections.

`GET /healthz` returns `{ ok: true }`. `GET /readyz` returns 200 while this local listener accepts work and 503 after revocation. Neither response reveals configuration. This WebSocket-only readiness does not certify TLS proxy configuration, UDP reachability or a production deployment.

## WebTransport server

`createNodeWebTransportRelayServer` is a separate entry. Both optional peers are exact `1.6.11` versions. A WebSocket-only install needs neither peer.

```ts
import { createNodeWebTransportRelayServer } from "waffle-relay/node-webtransport";

const relay = createNodeWebTransportRelayServer({
  credential: httpCredential,
  allowedOrigins: [pageOrigin],
  tcp: {
    tokenSecret,
    destinations,
    webtransport: {
      bind: { host: "0.0.0.0", port: 4433 },
      advertisedUrl: "https://relay.example:4433/v1/tcp/wt",
      certificate: "rotating-hash"
    },
  },
});
await relay.tcp.ready;
relay.server.listen(8787, "127.0.0.1");
```

WebTransport binds the configured numeric interface and disables address reuse. A wildcard bind is
allowed only with an explicit `advertisedUrl`; Waffle never derives a public URL from a wildcard or
container address. A loopback bind without `advertisedUrl` may use port 0: the kernel assigns a free port
to each endpoint, and discovery advertises the one it bound. An explicit `advertisedUrl` requires a
fixed port. The exact `/v1/tcp/wt` path and one canonical allowed Origin are checked before
accepting a session. Sessions are capped at 64. Each session must complete an authenticated stream
within ten seconds. Every stream uses the same destination policy, token scope, connection count,
subject count and rate accounting as WebSocket.

`POST /v1/tcp/session` requires a bearer token and an allowed Origin. It returns `{ v: 1, webtransport: { url, certificateHashes } | null }` with `Cache-Control: no-store`. A generated certificate has exactly one SHA-256 hash, encoded as unpadded base64url. Discovery returns null while starting, recycling, failed or closed. The readiness response is false during those states. Health does not prove remote UDP reachability.

Generated certificates use P-256 and last 13 days. The relay creates each one and its key in memory and never writes either to disk. The default seven-day rotation stops only the WebTransport endpoint and starts a new one on the same configured port. Live WebTransport connections reset with `ECONNRESET` and are never replayed. Existing WebSocket connections remain open. The exact pinned native library cannot replace a running HTTP/3 certificate; the relay never calls its ineffective `updateCert` wrapper.

`rotationMs` is an integer between one second and 12 days. A wall-clock check runs every minute, and discovery checks again before advertising a hash. Clock rollback, the renewal time or the one-hour expiry guard triggers the same fenced operation. The certificate is checked before construction and again before publication. An endpoint owns its admissions before any asynchronous step. Close and rotation share one monotonic 12-second operation budget. This bounds asynchronous work, not a native synchronous call that does not return. Failed cleanup rejects and retains its ownership record. `close()` may be called at any point of a rotation: it joins the work in flight, then stops every endpoint still owned. A rejected relay `close()` is not final. Calling it again starts a new attempt with a new budget, and it resolves once the retained work has settled. A stream whose own cleanup failed stays counted, so later calls keep rejecting for it.

`onEndpointFailure` receives only `{ code, manualActionRequired }`. Its return value cannot hold lifecycle serialization. Throws, rejected promises and calls to `close()` do not prevent the CLI's independent fatal finalizer. Fatal generated-certificate failures make the CLI exit 1 after cleanup. An operator-provided `{ cert, key }` certificate uses normal browser chain and hostname validation and advertises no hash. Expiry in that mode requires replacing the files and restarting the service; it does not cause an automatic restart loop.

After the open header, WebTransport uses length-framed DATA, logical FIN and CREDIT. DATA is `0x00`, a four-byte big-endian length from 1 through 65536, then payload. FIN is `0x01`. CREDIT is `0x02` plus a positive four-byte increment. This differs from WebSocket message framing, which needs no DATA length. The incremental decoder charges each declared DATA length before storing payload and copies out of native staging.

Upload credit returns at the successful target-write callback. Download credit returns when the pull-driven readable hands an owned chunk to its consumer. Credit coalesces at a quarter-window threshold, and the peer-FIN credit flush in [TCP protocol v1](#tcp-protocol-v1) applies. Native close requires both logical FINs, consumed and credited input, empty writer slots and no write in flight. Native EOF before peer FIN, inside a frame or while send credit remains outstanding is a protocol error. RESET_STREAM and STOP_SENDING reset the connection. To refuse an open, the server writes the complete length-prefixed open-error reply, finishes its QUIC send direction with a transport FIN, then sends STOP_SENDING(1) on the receive direction. A refusal carries no logical FIN frame. The stop never goes first: Firefox before 160 discards a bidirectional stream's unread input, the reply included, when STOP_SENDING arrives. Chromium can report that later stop as a code-less abort when its tab is busy. Server application codes are 1 for target reset, 2 for idle timeout, 3 for a relay limit and 4 for shutdown or rotation. The native adapter sends `{ code }` privately and recognizes only the pinned library's exact bounded reset messages. No internal message reaches the guest.

Browser support is feature-detected. Passing Chromium tests does not establish Safari or iPhone WebTransport support. Those devices use WebSocket unless the complete authenticated stream and certificate-hash probe succeeds on the actual device.

## Native server

`packages/waffle-relay/server` builds the native `waffle-relay` binary. It reads the same
`serve --config` file as the Node CLI, with the same validation, and replaces the Node server once
the conformance suite passes on it. Development mode (`serve --dev`) keeps its loopback-only rules.

The config adds two optional fields:

- `tcp.resolver`: `{ "nameservers": [{ "host": "10.0.0.53", "port": 53 }] }`, one to eight numeric
  nameservers that replace the system list.
- `diagnostics`: `{ "host": "127.0.0.1", "port": 0 }`, a loopback-only listener for `GET /diagnostics`.

Unknown fields fail, and an explicit `null` is a type error, not an absent field. Every listener
accepts port 0. The first line on stdout is the ready event with the bound ports:

```json
{
  "event": "ready",
  "listen": { "host": "127.0.0.1", "port": 41234 },
  "diagnostics": { "host": "127.0.0.1", "port": 41235 },
  "webtransport": { "host": "127.0.0.1", "port": 41236 },
  "time": "…"
}
```

`webtransport` appears only with `tcp.webtransport`.

A startup failure prints one line to stderr and exits 1, before any listener binds. Error text
names known fields and entry positions (such as `tcp.destinations[2]`), never values or unknown
key names, so a misplaced secret is not echoed. An unknown key is reported by line and column.

**Resolution.** The Node server called `getaddrinfo`. The native server asks the system nameservers
(or `tcp.resolver`) for A and AAAA together and reads the hosts file. It appends no search domain,
because grant keys are exact names, and caches nothing between opens. Each family uses addresses of
its requested type owned by the final name in a NOERROR reply. The resolver follows up to eight
CNAME hops within a reply. If a CNAME chain ends at a name with no address of the requested type,
the resolver queries that name separately, with up to eight follow-up questions per family.
Exceeding either limit fails resolution. "No records" (NXDOMAIN or NODATA) is an empty family.
Any other outcome in either family (SERVFAIL, REFUSED, the resolver's own timeout, a malformed reply
or another response code) fails the open with
`dns-failed`, even when the other family answered, and so does an empty answer in both families.
After the hosts file, the resolver asks the nameservers one at a time, in order. Each attempt sends
one query to each nameserver and waits up to `timeout` for it, and moves to the next nameserver only
after a failure. On Linux, a UDP port refusal that quotes the complete outgoing DNS question
and its destination ends that attempt immediately. Other UDP error notifications leave the
resolver waiting for a reply within the question's timeout. NXDOMAIN is an answer.
Each question, the name and then each CNAME target, is asked on its own. One query to one nameserver
gets one `timeout`, which also covers the TCP retry after a truncated reply. A question that runs
out of time goes to the next nameserver. With the
system configuration, `timeout` (capped at 30 seconds), `attempts` (capped at 5) and `edns0` come
from `resolv.conf`, as resolv.conf(5) defines them; `tcp.resolver` uses 5 seconds and 2 attempts. The whole resolution also
runs under the open's `connectTimeoutMs` budget: a lookup still unfinished when the budget runs out,
or finishing at that moment, ends the open with `target-timeout`, and what remains of the budget
carries over to the dial.
Every answer is classified as before, and the target socket receives one numeric address: the first
IPv4 answer, or the first IPv6 answer when there is no IPv4 answer. An open holds its
`maxConnections` slot from before its request is read until it closes, so `maxConnections` bounds
lookups in flight.

**Connections.** Each accepted connection on the relay listener holds one lease from accept until
its socket closes. The budget is `maxConnections` plus eight, so health checks and refusals still
get through while every stream slot is in use. Over budget, the socket is closed before anything is
read. A connection must send its request head within `headerTimeoutMs`, the head is at most 16 KiB,
and each connection serves one request.

**Health and diagnostics.** `GET /healthz` and `GET /readyz` behave as above. `GET /diagnostics` on
the diagnostics listener returns the conformance contract's shape: `ready`, `activeStreams`,
`activeSessions` (live WebTransport sessions), `activeLeases` (connection leases on both carriers)
and per-flow `flows`. The server
takes accepts from the two listeners in turn, so a relay listener that is always ready cannot starve
diagnostics. Once shutdown starts, a connection accepted in the same instant is not served.

**WebSocket streams.** `GET /v1/tcp` follows [TCP protocol v1](#tcp-protocol-v1). An upgraded
stream keeps its connection's lease and takes one global admission until its carrier closes. Each
stream reads from the target only while the client has granted credit, at most 64 KiB at a time,
and hands the carrier one frame at a time. Its upload store holds at most the server's receive
window. The dial and the open reply finish within what is left of the open's `connectTimeoutMs`
budget. A connection that completes at or after the deadline is closed unused and the open is
`target-timeout`; a reply not handed by the deadline drops the carrier. An open header that arrives at or after `headerTimeoutMs` closes with 1008.
Drain-deadline expiry closes with 4003 and the log reason `drain-expired`, and a dial that fails
with `EHOSTUNREACH` or `ENETUNREACH` is `target-unreachable`. A refused open's reply is followed by
close 4001; a refused upgrade (origin or limit) closes with 1000 after its reply.

**Issuer and discovery.** `POST /v1/tcp/token` and `POST /v1/tcp/session` behave as described in
[TCP tokens and issuer](#tcp-tokens-and-issuer). Without `tcp.webtransport`, discovery returns
`{ v: 1, webtransport: null }`.

**WebTransport.** With `tcp.webtransport`, a QUIC endpoint binds the configured UDP address
before the TCP listener, and a busy port is a startup error. Without
`advertisedUrl` the URL is derived from the bound loopback address and port.

- *Connections.* quinn queues at most 144 connection attempts of up to 64 KiB each. The relay takes
  a lease from its own pool of 72 (64 sessions plus 8) when quinn hands an attempt over, before the
  handshake, and refuses the attempt when the pool is empty. The lease is held until the connection
  and its streams are gone, including a session close still waiting for its peer (at most three
  round trips).
- *Request.* The handshake, HTTP/3 SETTINGS and CONNECT request finish within `headerTimeoutMs`.
  The request's raw `:path` must be exactly `/v1/tcp/wt`, byte for byte, and the request must carry
  exactly one Origin header naming an allowed Origin; otherwise it is answered 403. While not ready,
  or with 64 sessions live, it is answered 503.
- *Sessions.* A session must hand a success reply on one of its streams within 10 seconds, or it is
  closed with application code 3 and reason `authentication-timeout`, however busy it is. The first
  success reply ends that deadline for the session. A client may have 64 bidirectional streams
  open beside the CONNECT stream, and 8 unidirectional ones; quinn returns stream credit in
  batches, once 9 streams have closed. Each bidirectional stream takes a
  global admission when it arrives, so WebSocket and WebTransport streams share `maxConnections`. A
  stream that finds every admission taken is reset and stopped with code 3 and logged as `denied`
  with reason `limit`. Unidirectional streams are stopped with code 3; datagrams are discarded,
  including one naming another session. After authentication, the relay closes the session with
  application code 2 and logs `session-idle` when no admitted bidirectional streams remain for
  `tcp.webtransport.sessionIdleTimeoutMs`. The default is 30,000 ms to allow reuse between
  connects. The setting accepts integers from 1 through 2,147,483,647 and applies even if the
  per-stream `idleTimeoutMs` is 0. A new admitted stream restarts the idle period after its
  cleanup. Once the browser reports the idle close, the client makes a new WebTransport session
  on the next connect. QUIC still closes a connection after 30 seconds without a response to
  keep-alives.
- *Streams.* The open header must arrive within `headerTimeoutMs`, or the stream is reset with code
  3 (`header-timeout`). A graceful close sends the transport FIN after both logical FINs, then waits
  up to five seconds for the client's transport FIN and its acknowledgement of everything sent;
  otherwise the stream is reset with code 3 (`drain-expired`). A reset or STOP_SENDING from the
  client during that wait ends it at once. A refusal is the whole open-error
  reply, the transport FIN, the client's acknowledgement of both, then STOP_SENDING(1). If that has
  not finished within five seconds, both directions are reset and stopped with code 1; the session
  and its other streams continue. A RESET_STREAM or STOP_SENDING from the client ends the stream at
  once, even while the target is silent, and is logged as `carrier-loss` without a `resetCode`.
- *Certificates.* A generated certificate (P-256, 13 days, no SANs) is replaced at its rotation time
  (`rotationMs`, default seven days), after the wall clock moves backwards, or within an hour of
  expiry. The listener and discovery switch to the new certificate together. quinn applies it to new
  connections only, so live sessions keep working, while a new session pinned to the old hash fails
  its handshake. A replacement that cannot be built is never presented or advertised; the rotation
  is retried a minute later. Operator certificate files must be valid now, match the advertised
  hostname and match their key. A warning is logged a week before expiry; at expiry the endpoint
  stops accepting connections, discovery returns null, live sessions continue, and the files must
  be replaced and the relay restarted.
  Each change is a `webtransport-endpoint` log event with `result` (`started`, `rotated`,
  `rotation-failed`, `certificate-soon-expiring` or `certificate-expired`), the certificate's
  `certificateSha256` and `notAfter`, and `manualActionRequired`.
- *Discovery.* `{ v: 1, webtransport: { url, certificateHashes: [{ algorithm: "sha-256", value }] } }`
  for a generated certificate, `{ v: 1, webtransport: { url } }` for operator files, and
  `webtransport: null` outside the certificate's validity or, for a pinned certificate, within an
  hour of its expiry.
- *Shutdown.* Each WebTransport stream is reset with code 4, then its session is closed with code 4.
  When the five-second grace ends, streams still open are reset at once, and their sessions are
  closed with code 4 too. A closing session keeps its slot and lease while the close reaches its
  client. The relay waits up to five more seconds for those closes, then closes the endpoint with
  the same code 4 for any connection still open.

**Logs.** Events are JSON lines on stdout, written through a queue of 1,024 events. When the queue
is full, events are dropped and the next line is a `log-dropped` event with the count. The line
after `ready` is a `budget` event: the count cap and per-unit byte figure of each phase (connection
leases, QUIC connection leases with `tcp.webtransport`, admitted streams, DNS lookups and the log
queue) and their sum, the application's worst
case. With WebTransport enabled, the budget also includes the effective `sessionIdleTimeoutMs`.
Each admitted stream logs one `open` when its reply is handed to the carrier and one `close`
after cleanup, with `reason` (`fin`, `target-reset`, `idle-timeout`, `drain-expired`, `shutdown`,
`protocol`, `header-timeout` or `carrier-loss`) and `resetCode` for 4001 to 4004. A refused open,
including a refused upgrade, is one `denied` event with its `reason`, never a `close`. Shutdown
ends with a `stopped` event.

**Signals.** SIGTERM or SIGINT stops accepting, closes the listeners, closes live streams with
4004, waits up to five seconds for connections and streams, gives queued log lines up to two
seconds to reach stdout, then exits 0. A stdout reader that stopped draining does not hold the
process.

**Development token.** `serve --dev` mints its token, scoped to every `--destination`, and checks it
with the verifier before binding. It also checks that the open header a client sends with it, at the
largest window, fits the protocol's 8,192 bytes for every destination. A destination list that
fails either check (including more than 128 entries) is a startup error. The token is printed to
stderr after the ready line and lasts one hour.

**Image.** `server/Dockerfile` builds the static musl binary from the locked workspace and copies
it onto a distroless nonroot base; both bases are pinned by digest. The image runs
`serve --config /etc/waffle-relay/relay.json` as uid 65532, so a mounted secret file must be owned
by that uid with mode 0600, or the secret comes from `WAFFLE_RELAY_TOKEN_SECRET`.

