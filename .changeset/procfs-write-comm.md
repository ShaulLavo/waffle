---
"@waffle-os/runtime": patch
---

A process can rename itself by writing up to 15 bytes of its name to `/proc/self/comm` or its own `/proc/<pid>/comm`. A write to another process's name fails with `EINVAL`.
