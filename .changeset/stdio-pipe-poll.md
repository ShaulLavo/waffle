---
"@waffle-os/runtime": patch
---

Report `POLLERR` when a pipe bound to guest stdio loses its last reader. A writer with buffer space still reports `POLLOUT`.
