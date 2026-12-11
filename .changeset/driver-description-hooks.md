---
"@waffle-os/runtime": patch
---

`FilesystemDriver` gains two optional hooks. `openDescription(context, inode, access)` runs before the VFS builds a new open file description, from an open by name or a reopen of a descriptor, and a rejection fails the open. `closeDescription(inode, access)` runs at that description's final close with the access captured at the open. Descriptions shared by `dup`, fork, spawn or descriptor passing call neither hook. Drivers without the hooks open exactly as before.

`ContentRoot` gains `reusable`. A driver sets it to `false` when a revision's file identity and content version do not prove its bytes. Exec then reads such a revision on every run instead of reusing the module compiled for an earlier capture; identical bytes still share one compiled module.
