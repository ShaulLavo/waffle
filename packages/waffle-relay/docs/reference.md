# Relay reference

- `@waffle-os/relay` exports `createRelayConnect`, `RelayConnectError`, `RelayConnectOptions`,
  `RelayFetch`, `TcpTarget`, `TcpRemote`, `TcpStream`, `UdpFamily`, `UdpTarget`, `UdpPeer` and
  `UdpAssociation`.
- `@waffle-os/relay/node` exports `createNodeWebSocket` and `createNodeFetch` for Node and Bun
  clients.
- `@waffle-os/relay/token` exports `mintRelayToken` for trusted token issuers.

## TCP client

`createRelayConnect({ endpoint, getToken, carriers?, webSocket?, fetch?, windowBytes?, connectTimeoutMs? })` returns `{ connect, resolve, datagram, carrier, revoke, close }`. It imports no Waffle outbound connector module. Its stream shape is structurally compatible with a page-owned connector.

`endpoint` is an HTTPS root URL without credentials, query or fragment. HTTP is accepted only for `localhost`, `127.0.0.1` and `[::1]`. `getToken` runs for every connect. Tokens never enter the URL or guest state. Both carrier implementations load dynamically on the first connection. The default order is `["webtransport", "websocket"]`. WebTransport selection includes authenticated discovery, a ready session and creation of a bidirectional stream. That carrier setup has a three-second deadline. An unavailable API, invalid hash, discovery failure, session failure, stream-creation failure or setup timeout can select one WebSocket attempt before the open header is submitted. If setup fails on a reused WebTransport session, that connect falls back without starting cooldown. The client takes the old session out of selection and lets its streams drain while the next connect opens a fresh session. One retired session can drain at a time. While that slot is occupied, another session with a failed allocation stays selectable. Only a failed probe on a session created for that connect can start the five-minute WebSocket preference. Submitting the open header hands the target dial to the relay. From then on only the client deadline below applies, so a target that takes longer than three seconds to accept still opens over WebTransport, and a target timeout reports `ETIMEDOUT`. A failure after header submission is final, even if no reply arrived: the client never sends a second header and never falls back to WebSocket for that connect. A later independent connect can establish a fresh session. No established byte stream is replayed.

Browsers supply Origin. Node and Bun pass `webSocket: createNodeWebSocket(origin)`, imported from `@waffle-os/relay/node`. This adapter sets the exact page origin, disables compression and redirects, and caps messages at 64 KiB plus one type byte on `/v1/tcp` and at 66,056 bytes on `/v1/udp`. For the HTTP routes (`resolve` and WebTransport discovery) they pass `fetch: createNodeFetch(origin)`, which sends the same origin. Custom `webSocket` and `fetch` functions are trusted host adapters, not guest input.

`connect({ host, port, names? }, signal)` resolves after the successful open reply. `names` (at most two hostnames) may accompany only a numeric `host`; see pinned admission below. The result contains `readable`, `writable`, `remote` and diagnostic `counters`. Reader EOF is the target's FIN. Writer close sends FIN without ending reads. Abort, carrier loss and revocation reset the connection. Reader cancellation normally resets too. After writer FIN, reader cancellation instead discards replies while preserving already-sent uploads until both FINs or the drain deadline. Established connections never reconnect. `revoke()` fences admission synchronously. `close()` also joins allocated carrier cleanup. A caller-aborted connection retains the caller's abort reason. Other failures use redacted `RelayConnectError.code` values.

The 15 second client deadline includes token retrieval, lazy loading, carrier setup and open. The signal remains attached after open. The client does not retain a failed carrier for a later attempt. A late token result cannot create a carrier after revocation. Native adapters request force termination within the cleanup budget. Browsers expose no force-terminate API. Unsettled cleanup rejects `close()` and remains tracked rather than claiming release. The caller owns queued `WritableStream` writes and must await each write rather than enqueue an unbounded series.

## DNS client

`resolve(query, signal)` sends one DNS message (12 bytes to 4 KiB) to `POST /v1/dns` and resolves
with the relay's reply bytes. It takes a fresh token from `getToken`, sends it only in the
`Authorization` header, and shares the connect deadline, `revoke()` and `close()`. A refused
request rejects with `RelayConnectError`: `EACCES` for auth or Origin, `ECONNREFUSED` for a limit,
`ETIMEDOUT` at the deadline, `ENETUNREACH` when the relay is unreachable or shutting down, and
`ECONNRESET` for a malformed query or reply. DNS outcomes such as `NXDOMAIN` arrive as replies.

## UDP client

`datagram.open(family, signal)` opens one UDP association over `GET /v1/udp`, WebSocket only, and
resolves after the success reply. `family` is `4` or `6`. It takes a fresh token from `getToken` and
shares the connect deadline, `revoke()` and `close()`. The signal stays attached after the open:
aborting it, revocation and `close()` end the association with `ECONNRESET`. A refused open rejects
with the TCP open's error codes.

The association has `trySend({ host, port, names? }, bytes)`, `writable()`, `onDatagram(handler)`,
`closed` and `close()`. `host` is an IP literal and `names` (at most two hostnames) may admit it, as
a TCP pin's do. `trySend` returns false while the carrier holds more than 256 KiB, until
`writable()` settles, and throws `EACCES` for a target or payload the relay would refuse, such as an
IPv6 peer on a family `4` association (an IPv4-mapped address is its IPv4 peer) or more than 65,507
payload bytes to an IPv4 peer.
`onDatagram` receives each datagram with its `{ address, port, family }` source. `closed` settles
with the failure that ended the association, or undefined after `close()`.

## Native server

`waffle-relay serve --config relay.json` starts the release binary. The configuration requires a
numeric `listen` address and an exact `allowedOrigins` list. `tcp.tokenSecretFile` names the
owner-owned mode-0600 signing key, with at least 32 bytes. A protected
`WAFFLE_RELAY_TOKEN_SECRET` environment binding takes precedence. `tcp.destinations` defaults to
an empty list. Each entry has `{ host, port, connect?, allowMail?, udp? }`. Every entry grants TCP;
`udp: true` also grants UDP to the same key. `dns.public: true` lets `/v1/dns` answer any public
name, not only the entries' names. An optional numeric loopback
`diagnostics` listener serves machine-readable counters. Enable WebTransport with `tcp.webtransport`.
See [hosting](hosting.md) for a complete config.

All matching uses the same structured `{ host, port }` key. Names become lowercase ASCII through IDNA conversion, with one optional trailing dot removed. IPv6 literals are compressed. IPv4-mapped IPv6 keys become IPv4. Alternate IPv4 spellings, credentials, scopes, invalid labels and ambiguous authorities are rejected. The port is an integer from 1 to 65535.

Without an override, the server resolves all A and AAAA answers once per connection. Every answer must be globally routable. Empty resolution fails. Mixed global and private answers fail together. Mapped IPv6 DNS answers, loopback, private, tailnet, link-local, metadata, multicast and other special-use addresses fail. The target socket receives the selected numeric address directly and does not resolve again.

`connect` is an operator-only numeric override. It can reach private targets but cannot change which guest-visible key is allowed. The guest never selects an override, and a numeric open never reaches one. Ports 25, 465 and 587 in either the requested or override destination require `allowMail: true` at configuration load.

A numeric `host` is a pin (pinned admission). Its candidates are the literal, then each of up to two `names`, in order. A candidate admits the pin only if token and allowlist both grant it at the open's exact port, its entry has no override, and it vouches for the pin: the literal must be the pin and globally routable; a name is resolved again, A and AAAA within the open's budget, every answer is classified as above, and the pin must be one of them. The server dials exactly the pin and never another answer. With no admitting candidate the open is refused with the last candidate's refusal (`relay-auth` or `destination-denied`, never `dns-failed`), or `target-timeout` once the budget runs out; it never retries unpinned, and no candidate starts once the budget has run out. One open runs at most four lookups. A named `host` resolves as before and may not carry `names`.

TCP requests require one canonical non-null Origin matching `allowedOrigins` exactly. Missing, duplicated, malformed or alternate spellings fail. Policy failures create no target socket. The server rejects an invalid Origin at the handshake. An open rejected after the handshake returns an open-error reply and closes the stream. A pre-authentication lease budget bounds unauthenticated connections.

## TCP tokens and issuer

`@waffle-os/relay/token` exports `mintRelayToken(secret, claims)`. Claims contain integer Unix-second `exp`, optional printable opaque `sub` of at most 128 characters, and optional `dst` (TCP) and `udp` (UDP) scopes, each with at most 128 structured destination keys. Scope can narrow the server allowlist, never widen it. An omitted `dst` keeps the whole TCP allowlist; an omitted `udp` grants no UDP; an empty list grants nothing for its transport. A TCP-only token never authorizes UDP, and the relay checks the token, then the allowlist, for the transport in use.

The format is `v1.<base64url(JSON claims)>.<base64url(HMAC-SHA256)>`. The MAC input is `waffle-relay-tcp-v1.` followed by the encoded payload. The server verifies the MAC with HMAC-SHA256. `now >= exp` rejects without grace. Expiry beyond 24 hours also fails. Invalid tokens return only `relay-auth`.

The optional issuer is `{ credentialFile, ttlSeconds, destinations, udp? }`. Its credential differs from the TCP secret and is at least 32 bytes. Its `destinations` scope must be a subset of the relay allowlist, and its `udp` scope a subset of the entries with `udp: true`. `POST /v1/tcp/token` requires that separate bearer credential and an allowed Origin. The JSON body is `{ sub, dst, udp? }`. Each requested scope must be within the issuer's scope for that transport. The issued token always carries both claims, so a UDP-only token has `dst: []`. The issuer never authorizes a request merely because it arrived over a private network. It is absent in development mode.

## DNS route

`POST /v1/dns` shares the issuer's Origin, CORS and preflight handling. It requires a bearer relay
token and `Content-Type: application/dns-message`. The body is one query of at most 4 KiB, with
exactly one class-IN question, no records other than OPT and no bytes after the message. A missing or invalid token is 401,
another content type 415, a larger body 413 and any other malformed request 400, each with
`{ code }`. Every request counts as one attempt against the subject's `attemptsPerMinute` and holds
one of its `maxConnectionsPerSubject` slots until the reply; over either limit is 429 `limit`.

A name resolves only inside operator DNS scope ∩ token DNS scope. Operator scope is the entries'
hostnames, or every public name with `dns.public`. A public name has at least two labels. It lies
outside the special-use zones (`localhost`, `local`, `internal`, `invalid`, `test`, `example`,
`example.com`, `example.net`, `example.org`, `onion`, `alt`, and `arpa` except reverse names of global
addresses) and the common private-network suffixes (`lan`, `home`, `corp`, `localdomain`,
`intranet`, `private`). Such names resolve only when an entry lists them. `dns.public` assumes the
relay's resolver serves the public DNS view: the address check cannot screen the TXT, SRV or other
records of a private zone. Leave it off when that resolver also serves private zones. Token
scope is the operator scope when both claims are absent. Otherwise it is the hostnames of each
present claim, plus the entries' hostnames when `dst` is absent. A name outside scope gets
`NXDOMAIN` with Extended DNS Error 18 (Prohibited), and the relay sends no upstream query. An
Extended DNS Error travels in OPT, so a request without EDNS gets the same `NXDOMAIN` without it.

Question types A, AAAA, CNAME, TXT, MX, SRV, PTR and CAA go to the relay's resolver within
`connectTimeoutMs`; other types get `NOTIMP`. A resolver failure or timeout is `SERVFAIL`. The
relay rebuilds every reply: the request's ID and question, the upstream response code, and only the
CNAME chain from the question name plus the supported records of the chain's last name. The chain
must be valid: each name on it owns at most one class-IN CNAME, no name repeats and it has at most
eight links. Any other chain is `SERVFAIL` with no records. Authority
and Additional are dropped. OPT appears only when the request had one, advertising 1232 bytes. For
a name without a `connect` override, any non-global A or AAAA answer turns the reply into
`NXDOMAIN` with Extended DNS Error 15 (Blocked). An override name answers with the resolver's view.
A DNS answer grants no TCP or UDP destination.

## TCP protocol v1

`GET /v1/tcp` upgrades to one WebSocket per TCP stream. Its first message in each direction is UTF-8 JSON text, at most 8 KiB:

```json
{ "v": 1, "token": "<app-owned token>", "host": "db.example", "port": 5432, "window": 262144 }
```

A numeric `host` may add `"names": ["db.example"]`: one or two names, each spelled exactly as one canonical hostname (lowercase ASCII, no trailing dot). An empty or longer array, a value that is not an array of strings, any other spelling or an IP literal, or `names` with a named `host` is `protocol`. The client canonicalizes the names it is given before it sends them and omits an empty list.

The reply is `{ v: 1, ok: true, remote: { address, port, family }, window: 262144 }` or `{ v: 1, ok: false, code }`. The remote endpoint is the selected numeric target. A client sends no payload before success. A second header or data during opening is a protocol error. WebTransport uses the shared incremental decoder on the actual byte stream. Each open header has a two-byte big-endian length prefix. Prefix bytes and JSON can arrive in arbitrary fragments. Request-header rest rejects before target admission. The server observes and rejects additional input while opening, before its successful reply handoff. A client accepts merged success-header rest only after validating and installing its credit state. The WebSocket path continues to parse its first text message directly.

After open, binary messages begin with a type byte. `0` carries 1 to 65536 data bytes. `1` carries no payload and means FIN. `2` carries a nonzero big-endian u32 credit increment. Each header advertises its sender's receive window, an integer from 16384 through 262144. Each direction starts with the peer's window, which can differ from its own. Duplicate FIN, data after FIN, text after open, invalid types, malformed messages, excess credit and credit overruns close with 1008.

Both FINs and all acknowledged data are required for graceful close with 1000. Reset codes are 4001 for target reset, 4002 for idle timeout, 4003 for a relay limit, and 4004 for shutdown. Other abnormal closes are carrier loss. The five-second drain starts only after both logical FINs or guest full close. CREDIT remains valid after local FIN, so a slow reverse transfer can continue. The server preserves TCP half-close and enables `TCP_NODELAY` and keepalive.

These two rules apply on both carriers:

- **Peer-FIN credit flush.** A receiver coalesces credit until a quarter of its window is pending. Once it has seen the peer's FIN and consumed every byte that arrived before it, it credits all consumed bytes not yet credited at once, whatever their amount. It may credit consumed bytes earlier. It never credits bytes it has not consumed, so bytes still queued keep holding the sender's credit until they are consumed. Without this flush, a final amount below the threshold would never be credited and graceful close could not complete.
- **Drain expiry.** If the drain deadline expires before graceful close, the server closes as a relay limit: 4003 on WebSocket, application code 3 on WebTransport. Its close log reason is `drain-expired`.

Before open, auth, origin and policy errors map to `EACCES`, limits and refusal to `ECONNREFUSED`, DNS failure to `ENOTFOUND`, connect timeout to `ETIMEDOUT`, and target unreachability to `EHOSTUNREACH`. Carrier loss before a reply maps to `ENETUNREACH`, except on WebTransport after the open header is handed off: the relay may already be dialing the target, so that loss maps to `ECONNRESET` and the connect is final. After open, resets map to `ECONNRESET`.

## UDP protocol v1

`GET /v1/udp` upgrades to one WebSocket per guest UDP socket, with the TCP route's Origin and
pre-authentication rules. The first message is UTF-8 JSON text, at most 8 KiB:

```json
{ "v": 1, "token": "<app-owned token>", "family": 4 }
```

The reply is `{ v: 1, ok: true }` or `{ v: 1, ok: false, code }`, then a close with 4001. A token
without a `udp` claim, or with an empty one, is `relay-auth`. The open holds one of the subject's
`maxConnectionsPerSubject` slots for the association's life and counts one attempt. Family `6`
opens a dual-stack socket that also reaches IPv4 peers; family `4` reaches IPv4 only.

After the reply every message is binary, at most 66,056 bytes in either direction. Integers are
big-endian. A client datagram is:

| Bytes      | Field                                               |
| ---------- | --------------------------------------------------- |
| 1          | type `0`                                            |
| 2          | destination port, 1 to 65535                        |
| 1          | address family, `4` or `6`                          |
| 4 or 16    | destination address                                 |
| 1          | name count, 0 to 2                                  |
| 1 + n each | name length (1 to 253) and canonical hostname bytes |
| rest       | payload, at most 65,527 bytes                       |

A datagram to or from an IPv4 peer, an IPv4-mapped one included, carries at most 65,507 payload
bytes: IPv4's 65,535-byte length also counts its 20-byte header. A server datagram is type `0`,
family, source port, source address and payload. A larger message, a payload over its peer's family
limit, another type, a bad field, an address the association's family cannot reach, a name that is
not one canonical hostname, or text closes the association with 1008. A payload over the limit is
refused before rate limits and admission, since no socket could send it. Close 1000 from the client
ends it. Reset codes are those of the TCP route.

Each datagram to a peer without a live lease runs pinned admission for transport `udp`, under
`connectTimeoutMs`. Every attempt, admitted or denied, counts against the subject's
`attemptsPerMinute`. Past the token's `exp`, such a datagram is dropped before any lookup or
attempt. Admissions run one at a time, so a slow one also holds back datagrams to leased peers
until it finishes. A denied datagram is dropped; the association stays open. Only a datagram the
socket sent installs a lease for its exact address and port. Inbound datagrams are delivered only
from a live lease; others are dropped. A lease lives until the earliest of the token's `exp`, the
shortest TTL on the admitting name's CNAME chain and addresses (five minutes for a literal), and
five minutes without a send. Its expiry is absolute: a send refreshes only the idle limit. An
expired lease, including one whose answer expired during admission, is not used, and the next
datagram admits again. An association holds at most 64 live leases; a datagram to a 65th peer is
dropped. Every client datagram counts against `udpDatagramsPerSecond` and `udpBytesPerSecond` per
subject before any lease or admission; over either limit, it is dropped. Up to 256 datagrams or
256 KiB wait for the client, the one being written included; more are dropped. Idle timeout applies
to the association.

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
| `udpDatagramsPerSecond`    |    1000 |
| `udpBytesPerSecond`        | 4194304 |

The subject is `sub`, or a SHA-256 token hash when `sub` is absent. Rate accounting uses fixed one-minute windows. Inactive expired subjects are removed before admission. The bounded subject table rejects new subjects when full. Header and window limits may be lowered, not raised above protocol maxima. Client and server windows need not match. Each sender obeys the peer's mandatory advertised window. Idle timeout `0` disables that timer.

Loopback `GET /diagnostics` reports `activeStreams`, `activeSessions`, `activeLeases`, per-stream
`flows` and `udp`. `udp` holds the live `associations` and cumulative datagram counters: `sent`,
`sentBytes`, `received`, `receivedBytes`, and drops by cause (`denied`, `rateLimited`,
`leaseOverflow`, `expired`, `sendFailed`, `unleased`, `toClientDropped`). Each association's close
event carries the same counters. A flow reports `toTargetBytes` (upload waiting for the target), `toClientBytes` (download
handed to the carrier and awaiting credit), `serverBufferedBytes` (read from the target and waiting
for handoff), and cumulative `targetReadBytes`, `payloadHandedToCarrier`, `creditHandedToCarrier`
and `creditApplied`. The server reads from the target only with available client credit.

Decoded payload uses a fixed receive-window byte store. `dataMetadataUpperBound` is five times outstanding payload for WebTransport and once for WebSocket, including one-byte frames. `creditMetadataUpperBound` is 25 bytes for handed control, with a separate at-most-five-byte pending slot. One encoded DATA slot is at most 65541 bytes. `encodedSlotBytes` and `writeInFlight` expose writer ownership. An ordinary reader validates one returned backing buffer against `8192 + 2 + 6 * receiveWindow + 32` before copying. Parser scratch is fixed. No per-frame object queue accumulates.

These counters exclude helper queues. The injected helper publishes at most 1 MiB of guest-unread bytes, with one separate unpublished staging chunk of at most 64 KiB. Its unsettled-write budget remains at most 1 MiB and can conservatively include a partially handed write. It is not added to sender outstanding as an exact byte identity. Terminal reset freezes the ledger. `discardedBytes` counts intentional full-close consumption; `failedReceiveBytes` records received payload left unsettled on reset.

The server writes structured JSON to stdout. Each successful open has one terminal close event.
Denials carry a bounded reason. Events omit tokens, payload, credentials, raw errors and resolved
overrides.

`GET /healthz` returns `{ ok: true }`. `GET /readyz` returns 200 while local listeners accept work and 503 when admission is fenced. Check an exchange through the deployed proxy or UDP route to establish reachability.

## WebTransport server

`tcp.webtransport.bind` takes a numeric host and port. A non-loopback bind requires an explicit
`advertisedUrl` with an HTTPS authority and exact `/v1/tcp/wt` path. A loopback bind without an
advertised URL can use port 0. Discovery returns the bound port. The server checks the exact
CONNECT path and allowed Origin before accepting a session. Every stream uses the same token,
destination and stream-admission policy as WebSocket.

`POST /v1/tcp/session` requires a bearer token and an allowed Origin. It returns
`{ v: 1, webtransport: { url, certificateHashes } | null }` with `Cache-Control: no-store`. A generated
certificate advertises one unpadded base64url SHA-256 hash. A server with WebTransport disabled
returns `webtransport: null`.

The default `certificate: "rotating-hash"` generates an in-memory P-256 certificate valid for 13 days.
`rotationMs` accepts one second through 12 days and defaults to seven days. Rotation installs the
new certificate on the existing listener. Established sessions keep carrying streams, and new
sessions must use the current hash. An operator certificate uses
`certificate: { certFile, keyFile }` and normal browser chain and hostname validation. Replace the
files and restart the service to renew it.

The server gives each new session ten seconds to authenticate a stream.
`sessionIdleTimeoutMs` controls how long an authenticated session with no streams can stay open
(default 30 seconds). During shutdown the server fences admission, drains existing streams and
releases its HTTP, UDP and diagnostics listeners.

WebTransport uses a two-byte big-endian length before each open header and length-framed DATA,
FIN and CREDIT after the reply. The per-stream reset codes are 1 for target reset, 2 for idle
timeout, 3 for a relay limit or protocol violation, and 4 for shutdown.
