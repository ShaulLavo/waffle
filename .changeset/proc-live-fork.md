---
"@waffle-os/runtime": patch
---

A running child can open `/proc/self/stat` and its other process files immediately after `fork()`, before it calls `exec` or exits.
