---
"@waffle-os/runtime": patch
---

`BrowserRunnerLifecycle` keeps its scratch under `STORAGE_SCRATCH_ROOT`, in place of a fixed machine path. When that is unset it uses the system temp directory if its path is short enough for a browser `TMPDIR`, else `/tmp`; on macOS, whose per-user temp directory is too long, that means `/tmp`. A scratch path over the browser's 48-byte `TMPDIR` limit fails with the root's byte budget (39 bytes, after the `/w-XXXXXX` suffix): it names `STORAGE_SCRATCH_ROOT` when the root came from the default, and the root itself when the caller passed one.
