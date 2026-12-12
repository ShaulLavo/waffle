---
"@waffle-os/runtime": patch
---

When a process exits while a thread is still loading, the browser now has time to identify the thread's Worker before stopping it. This lets the runtime retire shared memory after the Worker exits.
