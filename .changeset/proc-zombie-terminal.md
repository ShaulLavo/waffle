---
"@waffle-os/runtime": patch
---

An unreaped child keeps its controlling terminal in `/proc/<pid>/stat` until the session detaches or hangs up. Reusing the terminal does not reattach the child.
