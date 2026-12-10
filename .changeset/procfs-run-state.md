---
"@waffle-os/runtime": patch
---

`/proc` reads the process owner's rows. `status` reports the process state (`R`, `S`, `T` or `Z`), its
thread group, parent, ids, process group and session, and adopted roots are listed. A zombie keeps
only `status` until its parent reaps it, a reaped pid's open files answer `ESRCH`, and each read
renders from one consistent capture of the row.
