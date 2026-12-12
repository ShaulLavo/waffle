---
"@waffle-os/runtime": patch
---

Programs linked with Waffle's continuation fork object can now run after preparation with `wafflify process`. Calling `fork()` returns `-1` with `errno` set to `ENOSYS`.
