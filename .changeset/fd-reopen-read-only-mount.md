---
"@waffle-os/runtime": patch
---

Reopening a file on a read-only mount through `/dev/fd/N` or `/proc/self/fd/N` for writing or with `O_TRUNC` now fails with `EROFS`, as on Linux, instead of `EACCES`.
