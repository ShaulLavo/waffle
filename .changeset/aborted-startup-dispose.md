---
"@waffle-os/runtime": patch
---

`runtime.dispose()` after a startup that an already-aborted `workspaceOwnership.signal` abandoned now resolves instead of rejecting with `EBADF`.
