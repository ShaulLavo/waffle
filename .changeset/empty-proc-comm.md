---
"@waffle-os/runtime": patch
---

An empty `write` to `/proc/self/comm` clears the process name. The same call on another process's descriptor returns `EINVAL`, or `ESRCH` if the process has been reaped. Empty `writev` calls and truncation leave the name unchanged.
