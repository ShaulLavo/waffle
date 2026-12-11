---
"@waffle-os/runtime": patch
---

A descriptor name with a leading zero, such as `/dev/fd/03` or `/proc/self/fd/03`, now names no descriptor and gives `ENOENT`, as on Linux, in `open`, `stat` and `posix_spawn` open actions. It used to name descriptor 3.
