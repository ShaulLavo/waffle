---
"@waffle-os/runtime": patch
---

A `posix_spawn` open action now answers as `open(2)` and `path_open` do. `O_CREAT` on `/dev/stdout`, `/dev/fd/N` or `/proc/self/fd/N` opens the descriptor's file instead of failing with `EINVAL`, so a child's `> /dev/stderr` redirection works. `O_EXCL` on such a name gives `EEXIST`. `O_CREAT` of a name ending in `/` gives `EISDIR`. A directory reached through a descriptor name gives `EISDIR` when opened for writing (it gave `EACCES`) or with `O_CREAT` (it gave `EINVAL`); `O_TRUNC` already gave `EISDIR`.

`path_open` now gives `EISDIR` instead of `EACCES` for an `O_TRUNC` open of a directory the caller may not read or write, as Linux's `may_open` does.
