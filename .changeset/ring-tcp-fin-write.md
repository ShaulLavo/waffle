---
"@waffle-os/runtime": patch
---

After a clean loopback TCP close, the network ring accepts the first nonempty write and reports `EPIPE` on the next write. A peer that only shut down its writes can still receive data.
