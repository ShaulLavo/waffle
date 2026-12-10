---
"@waffle-os/runtime": patch
---

A guest's `O_TRUNC` open of a devfs device such as `/dev/zero`, `/dev/full` or `/dev/urandom` now succeeds and leaves the device alone, as on Linux, instead of failing with `EINVAL`; a following write to `/dev/full` fails with `ENOSPC`. `pread` of `/dev/zero` or `/dev/full` now fills the buffer with zeros instead of reading nothing.
