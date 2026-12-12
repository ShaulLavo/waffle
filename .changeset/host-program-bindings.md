---
"@waffle-os/runtime": patch
---

`installPrograms` refuses to create or adopt a program marker on a host directory mount with `ENOTSUP`. A host file never runs a registered implementation. Execution fails with `EACCES` if its revision is bound or its resolved path or absolute lookup path is reserved. Other names can still run the host file's own bytes.
