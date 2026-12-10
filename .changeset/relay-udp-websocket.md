---
"@waffle-os/relay": patch
---

The relay client gains `datagram.open(family, signal)`, one UDP association over the native relay's new `GET /v1/udp` WebSocket route, and `createNodeWebSocket` caps that route's messages at 66,056 bytes. The relay admits each new peer through pinned admission for UDP, accepts replies only from peers it sent to, and expires each lease at the earliest of the token's expiry, the admitting answer's TTL and five idle minutes. `tcp.limits` gains `udpDatagramsPerSecond` and `udpBytesPerSecond`.
