---
"@waffle-os/runtime": patch
---

`VfsEngine.mount` returns `EBUSY` if the engine has started releasing the supplied driver. Mount a fresh driver to use the same path again.
