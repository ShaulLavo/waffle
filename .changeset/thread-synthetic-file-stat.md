---
"@waffle-os/runtime": patch
---

A pthread's `fd_filestat_get` and `fd_fdstat_get` of a synthetic `/etc` file now report what the main thread reports: a read-only regular file with the file's inode and its text's size. Before, a thread reported a character device of size 0.
