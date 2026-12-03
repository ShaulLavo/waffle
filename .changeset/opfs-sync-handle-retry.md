---
"@waffle-os/runtime": patch
---

Reopening a workspace right after another tab closes it no longer fails on WebKit. Opening a volume now retries OPFS lock errors for up to one second while the closing tab's sync handles are released. After that second, a lock error fails on the first attempt.
