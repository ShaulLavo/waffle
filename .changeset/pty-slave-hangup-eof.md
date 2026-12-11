---
"@waffle-os/runtime": patch
---

A pty slave whose master has closed is hung up as on Linux: its unread input is discarded, every later read returns 0, and writes and ioctls fail `EIO` (`TIOCSPGRP` fails `ENOTTY`). A read already parked when the master closes still returns the bytes it gathered, or `EIO` with none.
