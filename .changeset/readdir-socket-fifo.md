---
"@waffle-os/runtime": patch
---

`readdir` now reports a Unix socket's entry as `DT_SOCK` and a FIFO's as `DT_FIFO`. Before, both came through `fd_readdir` as Preview 1's `SOCKET_STREAM`, whose value wasi-libc's `DT_FIFO` shares, so a socket listed as a FIFO. `fd_readdir` now lists a FIFO as `UNKNOWN`, as its filestat already does, and the pinned wasi-libc `waffle-v0.4.12` maps the socket filetypes to `DT_SOCK` and stats an entry of unknown type, which the libc profile's extended filestat names as a FIFO. A guest linked against an older sysroot lists a FIFO as `DT_UNKNOWN`, so rebuild it against `waffle-v0.4.12`.
