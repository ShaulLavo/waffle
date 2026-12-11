---
"@waffle-os/runtime": patch
---

Exec, spawn and fork carry a FIFO end by its kernel slot, so a child, an exec successor or a fork child reads and writes it as the opening process does. The other side sees end of file or `EPIPE` only when the last copy in any process closes.
