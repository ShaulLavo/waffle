---
"@waffle-os/runtime": patch
"@waffle-os/relay": patch
---

Programs now get each character device's Linux number in `st_rdev`, so two character devices can be told apart: `/dev/null` 1:3, `/dev/zero` 1:5, `/dev/full` 1:7, `/dev/random` 1:8, `/dev/urandom` 1:9, `/dev/tty` 5:0, `/dev/ptmx` 5:2 and `/dev/pts/N` 136:N. A terminal with no pseudo-terminal behind it, such as the page's own stdio, reports the console's 5:1. Tools such as GNU `cmp` compare `st_rdev` to tell whether two character devices are the same file, and with every device at 0 they would take a terminal stdout for `/dev/null`. The libc profile's extended filestat grows from 88 to 96 bytes to carry the number, flagged by bit 4, so `fd_filestat_ext` and `path_filestat_ext` now require `buf_len == 96`, and the host interface is 7. A guest linked against an older sysroot passes 88 and gets `EINVAL`, so rebuild it against `waffle-v0.4.11`.

The pinned wasi-libc is now `waffle-v0.4.11`, which reads the number into `st_rdev` and makes `poll` report a pipe whose writers have closed and whose buffer is empty as `POLLHUP` alone, as Linux does, instead of `POLLIN | POLLHUP`. A host-supplied pipe `Stream` must report its queued bytes in `Readiness.nbytes` while readable, or `poll` takes it for drained.
