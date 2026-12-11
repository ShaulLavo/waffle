---
"@waffle-os/runtime": patch
---

`scripts/build-wasi-libc.sh` and the page-runner hosts keep their scratch under the system temp directory when no scratch variable is set, in place of a fixed machine path.
