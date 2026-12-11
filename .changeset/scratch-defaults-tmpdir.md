---
"@waffle-os/runtime": patch
---

`scripts/build-wasi-libc.sh` keeps its scratch under `${TMPDIR:-/tmp}` when `WASI_LIBC_SCRATCH_ROOT` is unset, in place of a fixed machine path. The page-runner hosts take their default root from `defaultScratchRoot`, as `BrowserRunnerLifecycle` does: `STORAGE_SCRATCH_ROOT`, else the system temp directory when it is short enough for a browser `TMPDIR`, else `/tmp`, which on macOS replaces the former `~/tmp`.
