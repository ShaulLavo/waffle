---
"@waffle-os/runtime": patch
---

Diskfs now checks 32 blocks at a time when looking for reclaimable space. This shortens the part of garbage collection that scans large volumes on the filesystem worker.
