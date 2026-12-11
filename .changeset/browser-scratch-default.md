---
"@waffle-os/runtime": patch
---

`BrowserRunnerLifecycle` keeps its scratch under `STORAGE_SCRATCH_ROOT`, or the system temp directory when that is unset, in place of a fixed machine path. A scratch path too long for the browser's `TMPDIR` now fails with a message naming the 48-byte limit and the variable to set.
