---
"@waffle-os/runtime": patch
---

Closing a socket now changes its peer before any later socket call sees the peer. A `send` right after `close()` of the other end of a `socketpair` could succeed instead of failing with `EPIPE`, and a nonblocking `recv` could fail with `EAGAIN` instead of reading end of file. This happened when the close's notice reached the socket router after the next call did. The kernel numbers each socket close and publishes the number in shared memory before `close()` returns. The router holds a call until it has applied every close published before the call arrived.
