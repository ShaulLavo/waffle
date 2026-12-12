---
"@waffle-os/runtime": patch
---

`/proc/<pid>/stat` and `status` now count live threads. Each thread, including the leader, has a `task/<tid>/` directory with `stat`, `status` and `comm`.
