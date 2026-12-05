---
"@waffle-os/runtime": patch
---

Spawning now runs in a dedicated process-owner Worker instead of a transaction inside the guest. A guest that is killed or stopped partway through a spawn, or whose filesystem Worker dies, no longer leaves a half-created child or a held pipe end behind.

A spawn request reaches the process owner without a message: the guest writes it into its own shared request area and rings the owner's doorbell, so spawning in Safari and other WebKit browsers is as fast as it was before the owner Worker.
