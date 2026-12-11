---
"@waffle-os/runtime": patch
---

`VfsEngine.unmount` releases the unmounted driver after it leaves the engine's mutation queue, so a driver whose release waits on a slow or stuck call no longer holds back writes, mounts and other mutations on every other filesystem. The mount still leaves the namespace inside the queue, and `unmount` still settles only once its driver is released.
