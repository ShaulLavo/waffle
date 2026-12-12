---
"@waffle-os/runtime": patch
---

A nonblocking TCP connect to a closed loopback port, including port zero, now returns `EINPROGRESS` and leaves `ECONNREFUSED` in `SO_ERROR`. The next connect reports the refusal or, if already consumed, `ECONNABORTED`. Until then, `listen` returns `EINVAL` without binding the socket or clearing the error. Shutdown after refusal prevents both operations from reusing the socket. A blocking refusal and a full listen backlog still allow an immediate retry.
