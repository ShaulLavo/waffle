---
"@waffle-os/runtime": patch
---

`installPrograms` refuses to create or adopt a program marker on a host directory mount with `ENOTSUP`. Executing a registered program through a host mount fails with `EACCES`, including when the mount covers an existing installation.
