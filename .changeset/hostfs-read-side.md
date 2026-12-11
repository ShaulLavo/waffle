---
"@waffle-os/runtime": patch
---

The filesystem gains a read-only driver for host directories on Linux, `HostDirectoryDriver`, which no runtime entry point mounts yet. Every host call names one checked component below a directory handle the driver holds, never follows a symlink, and refuses descriptors on other host mounts unless `crossMounts` allows their filesystem type. `MountType` and the driver kinds include `"host"`.
