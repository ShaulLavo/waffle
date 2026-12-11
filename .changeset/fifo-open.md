---
"@waffle-os/runtime": patch
---

`open()` on a FIFO now follows POSIX instead of failing with `ENOTSUP`. A read-only or write-only open waits for the other side, `O_WRONLY | O_NONBLOCK` with no reader fails `ENXIO`, `O_RDWR` and a nonblocking reader open at once, and a reader sees end of file only once no writer is open. A signal ends a waiting open with `EINTR`, or restarts it under `SA_RESTART`, and a job stop stops the opener. Only the process that opened a FIFO end can use it for now: spawn and exec refuse a FIFO end with `ENOTSUP`, as they refuse every relayed end. A process Worker whose endpoint relay fails to load now reports that and runs no guest code.
