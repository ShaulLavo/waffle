---
"@waffle-os/runtime": patch
---

A fork child can now call `getcwd()`, open relative paths and follow `..` from its own `/proc/self/task/<tid>` directory before exec.
