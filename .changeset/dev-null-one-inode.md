---
"@waffle-os/runtime": patch
---

`fstat` of an opened `/dev/null` reports the filesystem's `/dev/null` node, such as devfs's, so it agrees with `stat` of the name, as on Linux. Without a filesystem entry both still report the runtime's own null device.
