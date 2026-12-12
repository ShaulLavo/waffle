---
"@waffle-os/runtime": patch
---

When a host Unix stream closes with unread data, its peer now reads any queued bytes, gets `ECONNRESET` once, then reaches EOF. A write after close still fails with `EPIPE` and leaves the reset for the next read. This applies to both pathname and abstract sockets.
