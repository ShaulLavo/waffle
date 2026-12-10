---
"@waffle-os/runtime": patch
---

A `posix_spawn` open action now answers as `open(2)` and `path_open` do. `O_CREAT` on `/dev/stdout`, `/dev/fd/N` or `/proc/self/fd/N` opens the descriptor's file instead of failing with `EINVAL`, so a child's `> /dev/stderr` redirection works. `O_EXCL` on such a name gives `EEXIST`. `O_CREAT` of a name ending in `/` gives `EISDIR`. A directory reached through a descriptor name and opened with `O_CREAT`, `O_TRUNC` or for writing gives `EISDIR` instead of `EACCES`.
