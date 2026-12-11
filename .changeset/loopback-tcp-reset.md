---
"@waffle-os/runtime": patch
---

Loopback TCP resets a peer as Linux does. A close that leaves received bytes unread, or lingers zero seconds, resets the peer in place of its FIN, so the peer reads `ECONNRESET` (or `EPIPE` once it had the FIN) and polls `IN | OUT | ERR | HUP`. A write to a peer that closed cleanly succeeds and draws the reset, and later writes fail with `EPIPE`. A closing listener, TCP or Unix, resets the connections it never accepted, which read `ECONNRESET` instead of EOF.
