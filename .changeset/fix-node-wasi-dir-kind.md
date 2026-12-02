---
"@waffle-os/runtime": patch
---

Classify directories opened via Node WASI `path_open` without `O_DIRECTORY` using `fd_fdstat_get` so `DescriptorTable` records them as `directory` rather than `file`.
