---
"@waffle-os/runtime": patch
---

`ProcessController` (from `@waffle-os/runtime/adapter/host`) no longer has the optional `exited(event)` notification. The broker never relied on it, and nothing a controller does at exit is lost: observe exits through `supervisor.onChildExit`, `waitForExit`, or the parent's wait.
