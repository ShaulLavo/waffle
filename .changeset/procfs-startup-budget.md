---
"@waffle-os/runtime": patch
---

`/proc/meminfo` now reports the memory budget declared when its reservation handle opened, even if another handle opens on the same page before the filesystem starts. An unbounded handle still reports 4 GiB.
