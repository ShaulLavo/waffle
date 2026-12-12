---
"@waffle-os/runtime": patch
---

Guests can call `runtime_proc.thread_id()` to find their own entry under `/proc/<pid>/task`, including from a Wasm start section. The ID returned by `wasi.thread-spawn` stays local to the program image.
