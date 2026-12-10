---
"@waffle-os/runtime": patch
---

In Firefox, a lane that reads a pipe end or a synthetic `/etc` file another lane installed no longer waits forever. The page now answers the filesystem kernel's request for the pipe's shared state or the file's offset cell by id, on the channel it already uses for kernel requests, instead of on a one-shot port it closed at once: Firefox drops a message holding a `SharedArrayBuffer` when its sender closes the port in the same task. The page keeps answering until it disposes the kernel, and a request still waiting then fails `EIO`.
