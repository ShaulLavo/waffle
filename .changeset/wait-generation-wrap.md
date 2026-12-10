---
"@waffle-os/runtime": patch
---

A threaded program's `memory.atomic.wait` no longer traps after its 2,147,483,647th wait. Each supervised wait's registration generation now wraps back to 1, and the thread wait owner orders generations across the wrap, so a long-running program with a busy mutex or condition variable keeps running.
