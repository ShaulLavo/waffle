---
"@waffle-os/runtime": patch
---

`/proc/<pid>/stat` and `statm` now report the size of a running Wasm program's linear memory and use it to estimate resident pages.
