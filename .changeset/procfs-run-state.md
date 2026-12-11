---
"@waffle-os/runtime": patch
---

`/proc` reads the process owner's rows. `status` reports the process state (`R`, `S`, `T` or `Z`), its
thread group, parent, ids, process group and session, and adopted roots are listed. A zombie keeps
only `status` until its parent reaps it, a reaped pid's open files answer `ESRCH`, and each read
renders from one consistent capture of the row. A spawned child shows its parent's name and ids
until the page attaches it, as a Linux child does between `clone` and `execve`, and a fork child
that exits without exec does the same as a zombie. A new root is listed once its context is bound.
