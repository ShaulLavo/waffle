---
"@waffle-os/runtime": patch
---

Guests can call `runtime_proc.thread_id_of(local)` to find another thread of their own program under `/proc/<pid>/task`. It takes the local ID from `wasi.thread-spawn`, or `1` for the main thread, and returns that thread's public task ID. A missing or retired thread returns `-ESRCH`, an out-of-range ID `-EINVAL`, and a borrowed fork child `-ENOSYS`. Programs that do not import it are unaffected. The interrupt rewriter revision is now 39 in both the TypeScript loader and `wafflify`.
