# UDP over WebTransport datagrams

Status: Idea. Deferred until a latency-sensitive UDP program (a game, voice or media) needs it.
[ADR 008](../docs/adr/008-guest-udp-and-dns-through-the-relay.md) left this decision for after the
WebSocket route was measured.

## What the measurements show

Guest UDP reaches the relay as frames on `/v1/udp` over WebSocket. On a clean network that carrier
costs about 8 µs per loopback round trip, and the whole guest path through Waffle costs
60–160 µs in Chromium and Firefox. WebTransport would not change either number measurably.

The cost appears under loss. Test setup: 1200 B datagrams at 100/s, a 40 ms round trip, and loss
applied to each direction of the client-to-relay hop.

| Loss | Path | p99 | Arrive > 20 ms late | Lost |
| --- | --- | --- | --- | --- |
| 1% | UDP over WebSocket (Bun client) | 93 ms | 8% | 0% |
| 1% | plain UDP | 40 ms | 0% | 2% |
| 5% | UDP over WebSocket (Bun client) | 170 ms | 42% | 0% |
| 5% | plain UDP | 40 ms | 0% | 10% |
| 5% | TCP over one WebTransport stream (Chromium) | 260 ms | 55% | 0% |

QUIC datagrams (RFC 9221) are never retransmitted and never wait behind one another. Delivered
datagrams should therefore follow the plain UDP rows. The relay has no datagram support yet, so this
is an estimate, not a measurement. The last row was measured. It shows that a single QUIC stream
blocks the same way TCP does, so carrying UDP frames on a WebTransport stream gains nothing.

Request/response traffic (DNS, CPython sockets, curl) is well served by the WebSocket route. A
lost datagram costs it one retransmit.

## If it is built

- Carry the payload in WebTransport datagrams on the page's existing session. Keep association
  open, refusal and close on an ordered stream next to it.
- A QUIC datagram must fit in one packet: about 1,150–1,200 B of payload at QUIC's minimum packet
  size, more on a larger path MTU. Read the session's `maxDatagramSize` at runtime rather than
  hard-coding it. Larger datagrams go on the association's own ordered stream, so one association
  never spans two connections. Browsers without WebTransport keep the WebSocket route.
- Admission, leases, rate limits and teardown stay as ADR 008 defines them. Only the carrier
  changes. ADR 008 lists WebTransport datagrams as out of scope, so building this amends it.
- Gate: add `packages/waffle-relay/conformance/bench/udp.ts` with a round-trip probe, and a
  `tc netem` loss harness on the relay port next to `packages/waffle-relay/conformance/lab/`.
  The new path passes when its p99 at 1% loss is within 2 ms of plain UDP, for payloads up to
  the datagram limit.
