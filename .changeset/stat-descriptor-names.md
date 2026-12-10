---
"@waffle-os/runtime": patch
---

`stat` of `/dev/stdin`, `/dev/stdout`, `/dev/stderr`, `/dev/fd/N` or `/proc/self/fd/N` now reports the open descriptor's file, as `fstat` of that descriptor does, instead of failing with `ENOENT`. Programs that stat these names, such as `stat /dev/fd/3`, now see the file. A stat without the follow flag (`lstat`) still does not reach the descriptor. A closed descriptor still gives `ENOENT`.
