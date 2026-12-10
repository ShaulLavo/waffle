---
"@waffle-os/runtime": patch
---

The kernel's open now decides a guest open's access, by name and through `/dev/fd/N` or `/proc/self/fd/N`. A write or `O_TRUNC` open on a read-only mount fails with `EROFS` whatever the file's mode, the superuser can open a `0444` file for writing, and `O_DIRECTORY` on a regular file fails with `ENOTDIR` before access is checked. A `FileSystem` passed to `new Wasi({ fs })` must refuse an access the caller lacks in its own open.
