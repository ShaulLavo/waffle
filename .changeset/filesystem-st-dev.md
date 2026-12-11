---
"@waffle-os/runtime": patch
---

A guest's `stat` and `fstat` report `st_dev`: each filesystem instance (the root store, each tmpfs mount, procfs and devfs) has its own device number, so the mount roots, which all have inode 1, are no longer the same file to a guest that compares device and inode. The synthetic `/etc` files and `/dev/null` with no filesystem entry share one device number no filesystem takes.
