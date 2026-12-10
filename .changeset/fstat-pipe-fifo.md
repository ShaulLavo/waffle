---
"@waffle-os/runtime": patch
---

`fstat` of a pipe, such as a program's stdin or stdout when the runtime pipes it or either end of `pipe()`, now reports `S_IFIFO`, as on Linux, instead of an unknown file type. `stat` of `/dev/stdin` or `/dev/fd/N` naming a pipe follows the name to the pipe, so `test -p /dev/stdin` sees a FIFO too.
