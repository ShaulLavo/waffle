---
"@waffle-os/runtime": patch
---

`fstat` of an opened `/dev/null` reports the filesystem's `/dev/null` node when it is a character device numbered 1:3, such as devfs's, so it agrees with `stat` of the name, as on Linux. With no such node, because there is no entry or the entry is something else such as a regular file, it still reports the runtime's own null device.
