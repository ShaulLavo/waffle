---
"@waffle-os/runtime": patch
---

C2a WebKit spawn regression: release blocked until C2a′ merges (or C2a reverted).

Spawning now runs in a dedicated process-owner Worker instead of a transaction inside the guest. A guest that is killed or stopped partway through a spawn, or whose filesystem Worker dies, no longer leaves a half-created child or a held pipe end behind.
