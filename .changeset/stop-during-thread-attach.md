---
"@waffle-os/runtime": patch
---

A job stop now completes while a new thread waits for its filesystem connection. If that connection is replaced during startup, the spawn fails without running the thread or ending its process.
