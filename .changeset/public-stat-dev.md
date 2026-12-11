---
"@waffle-os/runtime": patch
---

`runtime.filesystem.stat` reports `dev`, the filesystem that holds the node. Each mount has its own, so two paths name one node only when both `dev` and `ino` match; the mount roots all have inode 1.
