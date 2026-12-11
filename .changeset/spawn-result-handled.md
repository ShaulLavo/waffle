---
"@waffle-os/runtime": patch
---

`runtime.spawn()`'s `result` no longer becomes an unhandled rejection when the runtime is disposed under a command whose result the caller never reads. A caller that awaits `result` still sees the rejection, as it does for a stream's `closed` promise.
