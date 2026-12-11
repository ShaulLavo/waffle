---
"@waffle-os/runtime": patch
---

A process Worker no longer loads the filesystem kernel's descriptor tables. The close-on-exec flag it reads moved into its own module, so the Worker's static graph from the generated entry points drops ten kernel modules (88 KB) and each process starts with about 8% fewer instructions spent importing it.
