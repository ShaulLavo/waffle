---
"@waffle-os/runtime": patch
---

Report Linux descriptor link modes and sizes in `/proc`, and report size zero for `exe`. A zombie keeps an empty `fd` directory until reap. Reading a held link after reap now fails with `EACCES`.
