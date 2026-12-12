---
"@waffle-os/runtime": patch
---

`/proc/<pid>/stat` and `status` now show `S` when the leader sleeps in a synchronous wait.
Each `task/<tid>` directory reports its own thread's state.
