---
"@waffle-os/runtime": patch
---

Export the VFS error, durability and stat types. The root and `./workspaces` entries now export `Errno`, `VfsErrnoError` and `ErrnoCode`, plus every type their filesystem and workspaces signatures name. `RootedFilesystem.stat` returns the new `VfsPathStat` export; the root `PathStat` still describes `runtime.filesystem.stat`.
