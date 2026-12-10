---
"@waffle-os/runtime": patch
---

Stopping a process no longer drops the pipe and terminal releases its filesystem lane had in flight: the stop waits for them, up to one second, and a release the lane declines goes back to the kernel. A signal now interrupts a guest waiting for a descriptor that another thread is still attaching, with `EINTR`.
