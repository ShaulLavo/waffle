---
"@waffle-os/runtime": patch
---

An empty send or write on a socket whose sends are shut fails with `EPIPE` and raises `SIGPIPE` unless `MSG_NOSIGNAL` is set, as on Linux. A TCP socket whose peer reset it reports `ECONNRESET` first, without `SIGPIPE`, and fails with `EPIPE` after that. It used to return 0 after a reset or a Unix stream peer's close, and an empty write never raised `SIGPIPE`. A connected socket's empty send still returns 0.

`fd_write` cannot tell an empty `writev` from an empty `write`, so an empty `writev` on such a socket also fails with `EPIPE` and raises `SIGPIPE`, where Linux returns 0.
