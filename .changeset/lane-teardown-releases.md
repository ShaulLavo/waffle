---
"@waffle-os/runtime": patch
---

Stopping a process no longer drops the pipe and terminal releases its filesystem lane had in flight: the stop waits for them, up to one second, and a release the lane declines goes back to the kernel when the process is revoked or its lane re-attaches. A Worker stopped past that bound is reported, and its memory is still freed once its exit is proven. A descriptor lookup that waits for another thread's lane attach is killable only: a fatal signal ends it, a job stop parks it, and any other signal stays pending, so the lookup never fails with `EINTR`.
