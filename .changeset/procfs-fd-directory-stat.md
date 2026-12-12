---
"@waffle-os/runtime": patch
---

The size of `/proc/<pid>/fd` now counts open descriptors. A held descriptor directory reports size zero after exit, then `fstat` fails with `ENOENT` after reap.
