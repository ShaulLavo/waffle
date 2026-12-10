---
"@waffle-os/runtime": patch
---

An open with `O_RDONLY | O_TRUNC` now empties the file in a `posix_spawn` open action, as it already did through `path_open` and as `open(2)` does on Linux. That includes opens through `/dev/fd/N` and `/proc/self/fd/N`. `O_TRUNC` now always asks for write permission on the file, so a file the caller may not write fails with `EACCES` and keeps its contents.
