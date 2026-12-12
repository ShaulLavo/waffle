---
"@waffle-os/runtime": patch
---

After a clean loopback TCP close, the network ring accepts the first nonempty write and reports `EPIPE` on the next write. A peer that only shut down its writes can still receive data. Cancelling a preview request, rejecting a receipt or disposing the client now resets both ring and kernel TCP servers. A partial write returns its accepted byte count before the next call reports the reset.
