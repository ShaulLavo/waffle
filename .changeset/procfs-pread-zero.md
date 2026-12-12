---
"@waffle-os/runtime": patch
---

Positioned reads of generated files such as `/proc/self/status` now return their contents even when the reported size is zero.
