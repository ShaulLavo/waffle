---
"@waffle-os/runtime": patch
---

Exec and spawn carry a pipe end that a lane reaches only through the kernel's relay by its kernel slot, so a child or exec successor started from that lane keeps the end open with a ring reference of its own. A rolled-back exec releases the references its successor took.
