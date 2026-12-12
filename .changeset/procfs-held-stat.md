---
"@waffle-os/runtime": patch
---

A held `/proc/<pid>/fd/N` link now reports size 64 even after the descriptor closes. Open links and files keep their uid and gid after the process is reaped.
