# ADR 008: Guest UDP and DNS through the relay

## Status

Accepted on 2026-12-09. Relay code lands in later pull requests; this record fixes the grants, routes
and admission rules that code must follow.

## Context

Guest programs linked against Waffle's wasi-libc get UDP sockets and musl's own resolver. The kernel
answers DNS at `127.0.0.1:53` and forwards each query to a page-injected `resolve` function. External
UDP leaves through a page-injected `datagram` function, beside the TCP connector of
[ADR 006](006-outbound-tcp-through-an-injected-connector.md). In browsers both functions are
`@waffle-os/relay` clients, and the relay server of [ADR 007](007-native-relay-server.md) serves them.
That server today speaks TCP only, and its grants name `{ host, port }` with no transport.

The guest is untrusted. The page owns egress policy and tokens; the relay operator owns the
destination allowlist. Tokens and the injected `connect`, `datagram` and `resolve` functions never
enter guest state, as ADR 006 already requires for the connector. A guest must not reach a UDP destination or DNS name that operator and token
do not both grant, including private, loopback, link-local and metadata addresses on the relay's side.
It must not turn the relay into an inbound UDP port or a reflector, or use DNS to rebind a name onto a
private address.

Out of scope: multicast and broadcast, raw sockets and ICMP errors for external UDP, DNSSEC, DoT, a
relay DNS cache, unsolicited inbound UDP, NAT traversal, and WebTransport datagrams as a carrier. The
relay does not guarantee the hostname or virtual host a guest intended on a numeric connect, and it
does not defend against a malicious operator or DNS spoofing between relay and upstream resolver.

## Decision

- **Transport-qualified grants.** Operator `destinations` entries gain `udp: true`, default false, so
  existing entries stay TCP-only. Tokens keep `dst` as TCP scope and add a `udp` claim with the same
  `{ host, port }` keys, under the same verifier and MAC. An absent `dst` keeps today's meaning
  (operator TCP scope); an absent `udp` grants no UDP. An empty list grants nothing for that transport.
  The issuer accepts a `udp` request within its configured UDP scope and always writes both claims, so
  a UDP-only token carries `dst: []`. A TCP-only token never authorizes UDP, and a DNS grant never
  implies either transport.
- **One resolver.** The existing hickory `SystemResolver` gains a raw message exchange. It also returns
  the shortest TTL on the admitting CNAME path with each answer set, as an absolute expiry fixed at
  resolution. There is no second resolver.
- **`POST /v1/dns`.** It reuses the issuer's Origin, CORS, preflight and bounded-body handling. The
  request carries a bearer token and one `application/dns-message` of at most 4 KiB with one question of
  class IN.
  - Scope is decided per name, operator DNS scope ∩ token DNS scope. Operator DNS scope is the
    hostnames of its TCP and UDP entries, or any public name with `dns.public: true`. Token DNS scope
    applies the absent-vs-empty rule per transport first, then takes the hostnames of the resulting
    grants:
    - With both claims absent, it is the operator DNS scope.
    - With `udp` present and `dst` absent, it is the operator's TCP hostnames plus the `udp` claim's
      hostnames, because an absent `dst` means operator TCP scope.
    - A present claim contributes its own hostnames; `dst: []` or `udp: []` contributes none. An
      issued UDP-only token carries `dst: []`, so it can resolve only its `udp` hostnames.
  - A name out of scope gets `NXDOMAIN` with EDE 18 (Prohibited) and no upstream query.
  - The relay rebuilds every reply: header, question, and an Answer section holding only records for
    the canonical QNAME and its validated CNAME chain, with types A, AAAA, CNAME, TXT, MX, SRV, PTR and
    CAA. Other types and the Authority and Additional sections are dropped; OPT is regenerated.
  - For a name without an operator override, any non-global A or AAAA answer turns the reply into
    `NXDOMAIN` with EDE 15 (Blocked). An override name answers with its configured DNS view and passes
    the same scope check as any other name.
  - DNS requests use the admission owner's per-subject rate and concurrency limits.
- **Every numeric target is a pin.** After canonical normalization, a numeric `host` is the pin,
  whether or not names come with it; the relay cannot tell a bare literal from an address learned
  through DNS. The kernel sends up to two candidate names from the hint set of the captured egress
  record. Names only authorize the pin; they are never targets. More than two names is a protocol
  error.
- **Hint set.** Each egress record keeps an LRU map of at most 4,096 addresses, each with at most two
  names. The kernel DNS forwarder fills it from A and AAAA records on a validated CNAME chain. Each
  name expires at the minimum TTL along its CNAME path, and a later use never renews it.
- **Pinned admission.** One path serves TCP opens and UDP sends under one deadline and a per-open
  budget of four lookups:
  1. The candidates are the literal, then each name. Each must pass the operator ∩ token grant for the
     transport and exact port. Operator policy alone never admits a literal.
  2. Override entries are excluded from pinned admission.
  3. A name is resolved completely and every answer classified with the existing mixed and private
     rules; a literal is classified directly.
  4. The relay admits when the pin equals the literal or appears in a name's classified answers, and
     dials exactly the pin with no further resolution. Otherwise it tries the next candidate and ends
     with `EACCES`. A failed pinned open never retries unpinned.
- **Named TCP opens stay as they are.** A TCP open by name shares the grant checks and deadline, then
  keeps today's resolver selection and operator override. Pin membership and override exclusion
  apply only to the pinned path. UDP has no named open.
- **`GET /v1/udp` over WebSocket.** Each guest UDP socket gets one WebSocket. The open is
  `{ v: 1, token, family }` and the reply `{ v: 1, ok: true }`. Binary frames follow. Every
  multi-byte integer is big-endian, as in TCP protocol v1, and every frame carries a numeric address:
  - Outbound: `type u8 = 0`, `port u16`, `family u8`, a 4- or 16-byte address, `nameCount u8` (at
    most 2), then per name a `len u8` and at most 253 bytes, then the payload. The header is at most
    529 bytes.
  - Inbound: `type u8 = 0`, `family u8`, `port u16`, a 4- or 16-byte address, then the payload. The
    header is at most 20 bytes.
  - The message cap is the largest UDP payload plus the largest outbound header, 65,527 + 529 = 66,056
    bytes. The server, the browser client and `createNodeWebSocket` all apply it on this route; the TCP
    route keeps its 65,537-byte cap.
- **Peer leases.** Each new destination runs pinned admission with transport `udp`, and every
  attempt, admitted or denied, counts against the subject's `attemptsPerMinute`. Only a successful
  send installs a lease on the exact address and port, and inbound datagrams are accepted only from a
  live lease. A lease lives for the shortest of token `exp`, the admitting answer's TTL (five minutes
  for a literal) and five idle minutes. Sends never extend the TTL bound. An expired lease, cached or
  mid-admission, is never used; the next send admits again with fresh resolution. At 64 live leases a
  new destination is dropped and counted.
- **Limits reuse the admission owner.** Associations per subject, datagrams and bytes per second per
  subject, and pre-authentication leases use the existing admission controls. Every queue is bounded
  by bytes and by records, and an empty datagram counts as a record. Overflow drops whole datagrams,
  as UDP does.
- **Teardown follows existing fences.** A relay association belongs to its socket's open file
  description, not to a process. A descriptor inherited by another process keeps it alive, so it ends
  only when the last descriptor referring to the socket closes or the runtime is disposed, under the
  same fences as TCP streams. A pending DNS exchange is cancelled when the socket or connection that
  asked closes, or the runtime is disposed. A cancelled exchange's late reply is discarded: it reaches
  no guest and adds no hint.

## Consequences

- ADR 007's TCP-only scope widens to UDP over WebSocket and the DNS route. Protocol v1 TCP framing and
  error codes do not change; TCP opens gain only the optional `names` field.
- The per-open DNS budget rises from two lookups to four. The server's memory budget report covers the
  UDP decoder and writer, the per-association queue and the larger lookup allowance.
- UDP rides a reliable, ordered carrier. That is valid UDP delivery, though not the latency profile
  of a datagram carrier.
- UDP over WebTransport, sharing the existing session owner, needs a later decision backed by
  measurements of the WebSocket route.
