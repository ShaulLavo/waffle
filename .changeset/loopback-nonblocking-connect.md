---
"@waffle-os/runtime": patch
---

A nonblocking TCP connect to a loopback port nothing listens on returns `EINPROGRESS` and leaves `ECONNREFUSED` in `SO_ERROR`, as on Linux, instead of failing at once. Until the next connect, the socket polls `IN | OUT | ERR | HUP`, and a read reports the refusal and then end of file. The next connect reports the failure, or `ECONNABORTED` once `SO_ERROR` took it. After any failed blocking connect, the socket is left as if it never connected.
