---
"@waffle-os/runtime": patch
---

A long-running threaded program no longer traps after about 2^31 `memory.atomic.wait` calls.
