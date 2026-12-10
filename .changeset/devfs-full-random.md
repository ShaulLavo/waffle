---
"@waffle-os/runtime": patch
---

devfs now has `/dev/full` and `/dev/random`, as Linux does. `/dev/full` reads zeros and fails every write with `ENOSPC`; `/dev/random` reads random bytes and accepts writes, as `/dev/urandom` does.
