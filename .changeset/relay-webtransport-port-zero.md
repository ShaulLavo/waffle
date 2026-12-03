---
"@waffle-os/relay": patch
---

The Node relay's `tcp.webtransport.bind` accepts port 0 for a loopback bind without `advertisedUrl`. The kernel assigns the port and session discovery advertises the one the endpoint bound, so callers no longer have to pick a UDP port before the relay starts.
