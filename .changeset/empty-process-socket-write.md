---
"@waffle-os/runtime": patch
---

`runtime_proc.write` now reports socket errors even when writing zero bytes. After `shutdown(SHUT_WR)` on a kernel socket, an empty write returns `-EPIPE` and raises `SIGPIPE` under the usual signal mask and disposition. Empty pipe writes still return 0.
