---
"@waffle-os/runtime": patch
---

When Waffle discards a staged process, it waits for the process's inherited pipe references to be released before reporting that cleanup is complete.
