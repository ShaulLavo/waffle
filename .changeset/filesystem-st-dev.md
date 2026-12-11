---
"@waffle-os/runtime": patch
---

A guest's `stat` and `fstat` report `st_dev`. Each filesystem instance (the root store, each tmpfs mount and procfs) takes its own device number on major 0, so the mount roots, which all have inode 1, are no longer the same file to a guest that compares device and inode. devfs keeps the reserved 0:2, which a terminal's descriptor reports too, so `fstat` and `stat` of `/dev/pts/N` agree. The synthetic `/etc` files and `/dev/null` with no filesystem entry share 0:1.
