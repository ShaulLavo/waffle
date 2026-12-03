---
"@waffle-os/runtime": patch
---

`lookup()` on a directory now gives each listed child its own modification and change time. Before, every child reported the directory's times, so a listing and a direct `lookup()` of the same file could disagree.
