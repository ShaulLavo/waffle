---
"@waffle-os/runtime": patch
---

`fd_pread` and `fd_pwrite` now check offsets in Linux's order. A negative offset returns `EINVAL` before the descriptor's kind decides, after the descriptor (`EBADF`) and rights (`ENOTCAPABLE`) checks. A `u64` offset of 2^63 or more counts as negative. Before, the kind could answer first: a synthetic `/etc` file's `pwrite` returned `EACCES`, a stream holding the seek right `ESPIPE`, and a directory `EISDIR`.

A regular file's offset above 2^53−1, the largest the runtime holds, now reads as past the end of the file: `pread` returns 0 bytes. `pwrite` there returns `EFBIG`. Before, the offset was rounded to the nearest JavaScript number and passed on to the filesystem.
