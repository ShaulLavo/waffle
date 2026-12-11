---
"@waffle-os/runtime": patch
---

`ProcessController` (from `@waffle-os/runtime/adapter/host`) no longer has the optional `exited(event)` notification, and the broker no longer calls it on a controller that still defines one. Observe exits through `supervisor.onChildExit`, `waitForExit`, or the parent's wait.
