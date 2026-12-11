---
"@waffle-os/runtime": patch
---

A pty slave whose master has closed reads end-of-file, as on Linux: its unread input is discarded and every later read returns 0. A read already parked when the master closes still returns the bytes it gathered, or EIO with none.
