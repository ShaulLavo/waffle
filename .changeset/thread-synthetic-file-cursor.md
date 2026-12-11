---
"@waffle-os/runtime": patch
---

A pthread's `fd_seek`, `fd_tell`, `fd_pread` and `fd_pwrite` on a synthetic `/etc` file now behave as on the main thread, through the one offset the two share: seeks and tells return the offset, `pread` reads at the given offset without moving it, and `pwrite` fails with `EACCES`. Before, a thread got `ENOTSUP` for seek and tell and `ESPIPE` for `pread` and `pwrite`, so `lseek`, `rewind` and `pread` on `/etc/hosts` failed in a pthread.
