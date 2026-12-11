---
"@waffle-os/runtime": patch
---

`fchmod`, `futimens` and direct directory `chmod`/`utimes` now publish their watch change before the next mutation can, so watchers see metadata changes in commit order.
