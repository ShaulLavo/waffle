---
"@waffle-os/runtime": patch
---

`fd_pread` and `fd_pwrite` now check the offset right after the descriptor and its rights, before the descriptor's kind. An offset below 0 or above 2^53−1 now returns `EINVAL` whatever the descriptor is, as Linux's `pread64` and `pwrite64` refuse a negative position on any descriptor. Before, the descriptor's kind could answer first:
- `pwrite` on a synthetic `/etc` file returned `EACCES`.
- `pread` far past 2^53 on one read 0 bytes.
- A stream that holds the seek right returned `ESPIPE`.
- A directory returned `EISDIR`.

A missing descriptor (`EBADF`) and missing rights (`ENOTCAPABLE`) still come first.
