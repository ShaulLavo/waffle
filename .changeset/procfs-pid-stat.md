---
"@waffle-os/runtime": patch
---

`/proc/<pid>` now has `stat`, `statm` and `comm` in Linux's layouts, the per-process files procps and toybox `ps`, `pgrep` and `top` read. `stat` reports a start time the filesystem kernel stamps from its own clock when a process starts; `exec` keeps it. Fields with no source yet, such as CPU times and memory sizes, are 0.
