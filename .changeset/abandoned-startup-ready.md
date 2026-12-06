---
"@waffle-os/runtime": patch
---

A startup that `workspaceOwnership.signal` abandons now always fails `filesystem.ready()` with the signal's reason. A memory filesystem's `ready()` could resolve instead, because its kernel answered before the abandoned startup settled.
