---
"@waffle-os/runtime": patch
---

An empty send or write on a socket whose sends are shut fails with `EPIPE` and raises `SIGPIPE` unless `MSG_NOSIGNAL` is set, as on Linux. It used to return 0 after a reset or a Unix stream peer's close, and an empty write never raised `SIGPIPE`. A connected socket's empty send still returns 0.
