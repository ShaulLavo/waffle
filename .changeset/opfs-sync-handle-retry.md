---
"@waffle-os/runtime": patch
---

On WebKit, opening a workspace right after another tab closes it now retries OPFS lock errors for up to one second, while the closing tab's sync handles are released. After that second, a lock error fails on the first attempt instead of being retried.
