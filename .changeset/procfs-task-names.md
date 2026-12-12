---
"@waffle-os/runtime": patch
---

Read a thread's files at `/proc/<tid>` or `/proc/<pid>/task/<tid>`. Writing `comm` changes only that thread's name. Each new shared thread inherits the name of the thread that created it.
