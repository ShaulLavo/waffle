---
"@waffle-os/runtime": patch
---

A child that exits after `fork()` without calling `exec` now keeps its own start time, name and credentials in `/proc` until it is reaped.
