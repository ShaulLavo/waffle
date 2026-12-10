---
"@waffle-os/runtime": patch
---

The kernel's open now decides a guest open's access, by name and through `/dev/fd/N` or `/proc/self/fd/N`. A write or `O_TRUNC` open on a read-only mount fails with `EROFS` whatever the file's mode, and `O_DIRECTORY` on a regular file fails with `ENOTDIR` before access is checked. Guests run as uid 1000 and cannot change it; only an embedder that runs a caller as uid 0 gets the superuser's access, which opens a `0444` file for writing as on Linux. A plain Preview 1 `path_open` of a `0555` directory with write rights now succeeds where it failed with `EACCES`; it grants nothing, because the directory opens read-only and the kernel checks every change inside it against the directory's mode. A `FileSystem` passed to `new Wasi({ fs })` must refuse an access the caller lacks in its own open.
