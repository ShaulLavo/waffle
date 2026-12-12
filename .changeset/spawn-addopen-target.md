---
"@waffle-os/runtime": patch
---

`posix_spawn` now closes the child’s target descriptor before resolving an `addopen` path. Opening `/dev/fd/9` into descriptor 9 fails with `ENOENT`. Opening a surviving duplicate still works, and the parent keeps its descriptors.
